import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { startFakeOauthProvider } from '../../fixtures/fakeOauthProvider';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * A sign-in through a client with `identity.link_verified_email`: the email
 * the provider verified is an identity of the actor, so a person added by
 * email and the one signing in with the provider are one actor.
 */

const RETURN_URL = 'https://app.example.com/signed-in';

type Account = { sub: string; email?: string; email_verified?: unknown };

describe('OAuth sign-in linking the verified email', () => {
  let provider: Awaited<ReturnType<typeof startFakeOauthProvider>>;
  let setup: Awaited<ReturnType<typeof setupProjectWithUsers>>;
  let google: string;
  let keycloak: string;
  let withoutOptIn: string;
  let seq = 0;

  const api = () => {
    return authenticatedTestClient(setup.userToken);
  };

  const clientBody = (identity: Record<string, unknown>) => {
    return {
      project_id: setup.projectId,
      name: 'verified-email',
      authorize_url: `${provider.url}/authorize`,
      token_url: `${provider.url}/token`,
      client_id: 'verified-email-client',
      scopes: ['openid', 'email'],
      redirect_uri: 'https://app.example.com/oauth/callback',
      identity: {
        userinfo_url: `${provider.url}/google/userinfo`,
        id_path: 'sub',
        email_path: 'email',
        email_verified_path: 'email_verified',
        ...identity,
      },
    };
  };

  const createClient = async (identity: Record<string, unknown>) => {
    const res = await api()
      .post('/api/v1/oauth-clients')
      .send(clientBody(identity));
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const start = async (oauthClientId: string, extra = {}) => {
    const started = await api()
      .post('/api/v1/oauth-connections')
      .send({
        oauth_client_id: oauthClientId,
        sign_in: true,
        return_url: RETURN_URL,
        ...extra,
      });
    expect(started.status).toBe(201);
    return new URL(started.body.authorize_url).searchParams.get(
      'state'
    ) as string;
  };

  const finish = async (state: string) => {
    const done = await testClient
      .get('/api/v1/oauth-connections/callback')
      .query({ code: 'good-code', state });
    expect(done.status).toBe(302);
    return Object.fromEntries(new URL(done.headers.location).searchParams);
  };

  const redeem = async (query: Record<string, string>) => {
    expect(query).toMatchObject({ status: 'connected' });
    const res = await api()
      .post('/api/v1/oauth-connections/sign-in/redeem')
      .send({ project_id: setup.projectId, sign_in_code: query.sign_in_code });
    expect(res.status).toBe(200);
    return res.body as { actor_id: string; created: boolean };
  };

  const answer = (account: Account) => {
    provider.state.identityBody = JSON.stringify(account);
  };

  const signIn = async (args: {
    client: string;
    account: Account;
    extra?: Record<string, unknown>;
  }) => {
    answer(args.account);
    return redeem(await finish(await start(args.client, args.extra)));
  };

  const person = () => {
    seq += 1;
    const id = `${Date.now()}${seq}`;
    return { sub: id, email: `person${id}@example.com`, email_verified: true };
  };

  const addActor = async (externalId: string) => {
    const res = await api().post('/api/v1/actors').send({
      project_id: setup.projectId,
      name: externalId,
      external_id: externalId,
    });
    return { id: res.body.id as string, status: res.status };
  };

  const identitiesOf = async (actorId: string) => {
    const res = await api().get(`/api/v1/actors/${actorId}/identities`);
    expect(res.status).toBe(200);
    return res.body.data as {
      identity: string;
      source: Record<string, unknown>;
    }[];
  };

  const identityNames = async (actorId: string) => {
    const rows = await identitiesOf(actorId);
    return rows
      .map((row) => {
        return row.identity;
      })
      .sort();
  };

  beforeAll(async () => {
    provider = await startFakeOauthProvider();
    setup = await setupProjectWithUsers({
      prefix: 'oauthemail',
      policyActions: ['oauth-clients:*', 'oauth-connections:*', 'actors:*'],
    });
    google = await createClient({
      provider: 'google',
      link_verified_email: true,
    });
    keycloak = await createClient({
      provider: 'keycloak',
      link_verified_email: true,
    });
    withoutOptIn = await createClient({ provider: 'google' });
  });

  afterAll(async () => {
    await provider.close();
  });

  test('an actor added by email first is the one signed in, holding both identities', async () => {
    const account = person();
    const added = await addActor(`email:${account.email}`);

    const signed = await signIn({ client: google, account });

    expect(signed).toMatchObject({ actor_id: added.id, created: false });
    const rows = await identitiesOf(added.id);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(
      expect.objectContaining({
        identity: `google:${account.sub}`,
        source: { type: 'oauth_client', id: google },
      })
    );
  });

  test('a person who signed in first is found when added by email', async () => {
    const account = person();
    const signed = await signIn({ client: google, account });

    const added = await addActor(`email:${account.email}`);

    expect(signed.created).toBe(true);
    expect(added).toEqual({ id: signed.actor_id, status: 200 });
    const actor = await api().get(`/api/v1/actors/${signed.actor_id}`);
    expect(actor.body.external_id).toBe(`google:${account.sub}`);
  });

  test('an actor signed in before the opt-in gets the email at its next sign-in', async () => {
    const account = person();
    const before = await signIn({ client: withoutOptIn, account });

    const after = await signIn({ client: google, account });

    expect(after).toMatchObject({ actor_id: before.actor_id, created: false });
    expect(await identityNames(before.actor_id)).toEqual([
      `email:${account.email}`,
      `google:${account.sub}`,
    ]);
  });

  test('the address is compared trimmed and lowercased, as a code sign-in stores it', async () => {
    const account = person();
    const added = await addActor(`email:${account.email}`);

    const signed = await signIn({
      client: google,
      account: { ...account, email: ` ${account.email.toUpperCase()} ` },
    });

    expect(signed.actor_id).toBe(added.id);
  });

  test('two providers verifying one address sign in as one actor', async () => {
    const account = person();
    const first = await signIn({ client: google, account });

    const second = await signIn({ client: keycloak, account });

    expect(second).toMatchObject({ actor_id: first.actor_id, created: false });
  });

  test.each([
    ['unverified', { email_verified: false }],
    ['verified as a string', { email_verified: 'true' }],
    ['with no verification', { email_verified: undefined }],
    ['absent', { email: undefined }],
    ['malformed', { email: 'not an address' }],
  ])('an email %s changes nothing', async (_label, override) => {
    const account = person();
    const added = await addActor(`email:${account.email}`);

    const signed = await signIn({
      client: google,
      account: { ...account, ...override },
    });

    expect(signed.created).toBe(true);
    expect(signed.actor_id).not.toBe(added.id);
    expect(await identityNames(signed.actor_id)).toEqual([
      `google:${account.sub}`,
    ]);
  });

  test('a client without the opt-in changes nothing', async () => {
    const account = person();
    const added = await addActor(`email:${account.email}`);

    const signed = await signIn({ client: withoutOptIn, account });

    expect(signed.created).toBe(true);
    expect(signed.actor_id).not.toBe(added.id);
    expect(await identityNames(signed.actor_id)).toEqual([
      `google:${account.sub}`,
    ]);
  });

  test('a provider identity another actor holds keeps that actor, and the email does not move', async () => {
    const account = person();
    const byProvider = await addActor(`google:${account.sub}`);
    const byEmail = await addActor(`email:${account.email}`);

    const signed = await signIn({ client: google, account });

    expect(signed).toEqual(
      expect.objectContaining({ actor_id: byProvider.id, created: false })
    );
    expect(await identityNames(byProvider.id)).toEqual([
      `google:${account.sub}`,
    ]);
    expect(await identityNames(byEmail.id)).toEqual([`email:${account.email}`]);
  });

  test('a sign-in with create_actor false finds the actor by its email', async () => {
    const account = person();
    const added = await addActor(`email:${account.email}`);

    const signed = await signIn({
      client: google,
      account,
      extra: { create_actor: false },
    });

    expect(signed).toMatchObject({ actor_id: added.id, created: false });
  });

  test('a sign-in with create_actor false creates nothing for an unknown person', async () => {
    const account = person();
    answer(account);

    const query = await finish(await start(google, { create_actor: false }));

    expect(query.error).toBe('OAUTH_SIGN_IN_IDENTITY_UNKNOWN');
    expect((await addActor(`email:${account.email}`)).status).toBe(201);
  });

  test('concurrent sign-ins through two providers land on one actor', async () => {
    for (let round = 0; round < 5; round += 1) {
      const account = person();
      answer(account);
      const states = await Promise.all(
        [google, keycloak, google, keycloak].map((client) => {
          return start(client);
        })
      );

      const signed = await Promise.all(
        states.map(async (state) => {
          return redeem(await finish(state));
        })
      );

      const ids = new Set(
        signed.map((one) => {
          return one.actor_id;
        })
      );
      expect(ids.size).toBe(1);
      expect(
        signed.filter((one) => {
          return one.created;
        })
      ).toHaveLength(1);
      expect(await identityNames([...ids][0])).toEqual([
        `email:${account.email}`,
        `google:${account.sub}`,
        `keycloak:${account.sub}`,
      ]);
    }
  });

  test.each([
    ['email_path', { email_path: undefined }],
    ['email_verified_path', { email_verified_path: undefined }],
  ])('400 naming link_verified_email without %s', async (_label, override) => {
    const res = await api()
      .post('/api/v1/oauth-clients')
      .send(
        clientBody({
          provider: 'google',
          link_verified_email: true,
          ...override,
        })
      );

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(res.body.error.meta.field).toBe('identity.link_verified_email');
  });
});
