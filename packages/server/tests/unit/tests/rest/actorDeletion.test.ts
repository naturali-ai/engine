import crypto from 'node:crypto';

import { db } from '../../../../src/db';
import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import { connectFixtureKinds } from '../../fixtures/channels/connectedKinds';
import { startFakeOauthProvider } from '../../fixtures/fakeOauthProvider';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { authenticatedTestClient, testClient } from '../../testClient';

type Provider = Awaited<ReturnType<typeof startFakeOauthProvider>>;

const PLAYBOOK_DEFINITION = {
  nodes: [
    {
      id: 'revenue',
      title: 'Annual revenue',
      kind: 'collect',
      final: true,
      inputs: [
        {
          name: 'annual_revenue',
          schema: { type: 'number', minimum: 0 },
          required: true,
          source: 'manual',
        },
      ],
    },
  ],
};

/** One item of each kind an actor owns, and where each reads back. */
type Owned = {
  actorId: string;
  caseId: string;
  memoryId: string;
  sessionId: string;
  oauthConnectionId: string;
  actorTokenId: string;
  addressId: string;
  /** The actor's message in a session that is not theirs. */
  messageText: string;
};

describe('DELETE /api/v1/actors/:actor_id removes what belongs to the actor', () => {
  let provider: Provider;
  let kinds: ReturnType<typeof connectFixtureKinds>;
  let adminToken: string;
  let userToken: string;
  let noPermToken: string;
  let projectId: string;
  let playbookId: string;
  let agentId: string;
  let oauthClientId: string;
  let sharedSessionId: string;
  let tokenPolicy: string;
  let seq = 0;
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;

  const admin = () => {
    return authenticatedTestClient(adminToken);
  };

  const created = async (path: string, body: Record<string, unknown>) => {
    const res = await admin().post(path).send(body);
    expect(res.status).toBeLessThan(300);
    return res.body as { id: string } & Record<string, unknown>;
  };

  const connect = async (actorId: string) => {
    const started = await created('/api/v1/oauth-connections', {
      oauth_client_id: oauthClientId,
      actor_id: actorId,
    });
    const done = await testClient
      .get('/api/v1/oauth-connections/callback')
      .query({
        code: 'good-code',
        state: new URL(String(started.authorize_url)).searchParams.get(
          'state'
        ) as string,
      });
    expect(done.status).toBe(200);
    return done.body.id as string;
  };

  /** An actor holding one item of each kind it can own. */
  const ownEverything = async (): Promise<Owned> => {
    seq += 1;
    const { id: actorId } = await created('/api/v1/actors', {
      project_id: projectId,
      name: `owner-${seq}`,
      external_id: `ext-${seq}-${crypto.randomUUID()}`,
    });
    const playbookCase = await createPlaybookCase({
      client: admin(),
      playbookId,
      body: { subject: `client-${seq}`, actor_id: actorId },
    });
    expect(playbookCase.status).toBe(201);
    const store = await created('/api/v1/memory-stores', {
      project_id: projectId,
      name: `owned-${seq}`,
    });
    const memory = await created('/api/v1/memories', {
      memory_store_id: store.id,
      content: `fact ${seq}`,
      actor_id: actorId,
    });
    const session = await created('/api/v1/sessions', {
      agent_id: agentId,
      actor_id: actorId,
    });
    await created(`/api/v1/sessions/${session.id}/messages`, {
      message: `own session ${seq}`,
    });
    const messageText = `in a shared session ${seq}`;
    await created(`/api/v1/sessions/${sharedSessionId}/messages`, {
      message: messageText,
      actor_id: actorId,
    });
    const token = await created('/api/v1/actor-tokens', {
      actor_id: actorId,
      audience: 'https://api.example.com',
      policy_ids: [tokenPolicy],
    });
    const address = await created('/api/v1/addresses', {
      project_id: projectId,
      identifier: `telegram:dm:${seq}`,
      actor_id: actorId,
    });
    return {
      actorId,
      addressId: address.id,
      caseId: playbookCase.body.id,
      memoryId: memory.id,
      sessionId: session.id,
      oauthConnectionId: await connect(actorId),
      actorTokenId: String(token.id ?? token.actor_token_id),
      messageText,
    };
  };

  /** What of `owned` still reads back, by kind. */
  const remaining = async (owned: Owned) => {
    const reads = {
      playbook_case: `/api/v1/playbook-cases/${owned.caseId}`,
      memory: `/api/v1/memories/${owned.memoryId}`,
      session: `/api/v1/sessions/${owned.sessionId}`,
      oauth_connection: `/api/v1/oauth-connections/${owned.oauthConnectionId}`,
      address: `/api/v1/addresses/${owned.addressId}`,
    };
    const found: string[] = [];
    for (const [kind, path] of Object.entries(reads)) {
      const res = await admin().get(path);
      if (res.status !== 404) found.push(kind);
    }
    const shared = await admin().get(
      `/api/v1/sessions/${sharedSessionId}/messages`
    );
    if (JSON.stringify(shared.body).includes(owned.messageText)) {
      found.push('message');
    }
    const actor = await db.Actor.findOne({
      where: { publicId: owned.actorId },
      attributes: ['id'],
    });
    const actorDbId = actor?.id as number | undefined;
    if (actorDbId !== undefined) {
      if (await db.ActorToken.count({ where: { actorId: actorDbId } })) {
        found.push('actor_token');
      }
      if (await db.ActorIdentity.count({ where: { actorId: actorDbId } })) {
        found.push('identity');
      }
    }
    return found;
  };

  beforeAll(async () => {
    process.env.PLAYBOOK_WORKER_DISABLED = 'true';
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    provider = await startFakeOauthProvider();
    kinds = connectFixtureKinds();
    const setup = await setupProjectWithUsers({
      prefix: 'actordeletion',
      policyActions: ['actors:DeleteActor', 'actors:GetActor'],
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    noPermToken = setup.noPermToken as string;
    projectId = setup.projectId;

    playbookId = (
      await created('/api/v1/playbooks', {
        policy_ids: await testGrant({ token: adminToken }),
        project_id: projectId,
        name: 'owned',
        definition: PLAYBOOK_DEFINITION,
      })
    ).id;
    const aiProvider = await created('/api/v1/ai-providers', {
      project_id: projectId,
      name: 'Deletion Provider',
      provider: 'ollama',
      default_model: 'llama3.2',
    });
    agentId = (
      await created('/api/v1/agents', {
        project_id: projectId,
        ai_provider_id: aiProvider.id,
        name: 'Deletion Agent',
      })
    ).id;
    sharedSessionId = (await created('/api/v1/sessions', { agent_id: agentId }))
      .id;
    const secret = await created('/api/v1/secrets', {
      project_id: projectId,
      name: 'client-secret',
      value: 'shh',
    });
    oauthClientId = (
      await created('/api/v1/oauth-clients', {
        project_id: projectId,
        name: 'fake',
        authorize_url: `${provider.url}/authorize`,
        token_url: `${provider.url}/token`,
        revocation_url: `${provider.url}/revoke`,
        client_id: 'fake-client',
        client_secret: `{{secret:${secret.id}}}`,
        scopes: ['tweet.read', 'offline.access'],
        redirect_uri: 'https://app.example.com/oauth/callback',
      })
    ).id;
    tokenPolicy = (
      await created('/api/v1/policies', {
        document: {
          statement: [{ effect: 'Allow', action: ['agents:ListSessions'] }],
        },
      })
    ).id;
  });

  afterAll(async () => {
    delete process.env.PLAYBOOK_WORKER_DISABLED;
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    kinds.disconnect();
    await provider.close();
  });

  test('an actor with one item of each kind leaves none, and the answer counts them', async () => {
    const owned = await ownEverything();
    expect(await remaining(owned)).toEqual([
      'playbook_case',
      'memory',
      'session',
      'oauth_connection',
      'address',
      'message',
      'actor_token',
      'identity',
    ]);

    const res = await authenticatedTestClient(userToken).delete(
      `/api/v1/actors/${owned.actorId}`
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: owned.actorId,
      removed: {
        playbook_cases: 1,
        sessions: 1,
        conversations: 0,
        messages: 1,
        memories: 1,
        oauth_connections: 1,
        actor_tokens: 1,
        identities: 1,
        addresses: 1,
        channel_conversations: 0,
      },
    });
    expect(await remaining(owned)).toEqual([]);
    expect((await admin().get(`/api/v1/actors/${owned.actorId}`)).status).toBe(
      404
    );
  });

  test('revokes the OAuth grant at the provider', async () => {
    const owned = await ownEverything();
    const before = provider.state.revokeRequests.length;

    const res = await admin().delete(`/api/v1/actors/${owned.actorId}`);

    expect(res.status).toBe(200);
    expect(provider.state.revokeRequests.length).toBe(before + 1);
  });

  test("another actor's items stay", async () => {
    const kept = await ownEverything();
    const gone = await ownEverything();

    const res = await admin().delete(`/api/v1/actors/${gone.actorId}`);

    expect(res.status).toBe(200);
    expect(await remaining(kept)).toEqual([
      'playbook_case',
      'memory',
      'session',
      'oauth_connection',
      'address',
      'message',
      'actor_token',
      'identity',
    ]);
  });

  describe('cases bound as upstream', () => {
    let downstreamId: string;

    const downstreamDefinition = () => {
      return {
        upstreams: [{ name: 'base', playbook_id: playbookId }],
        nodes: [
          {
            id: 'base',
            title: 'Base',
            kind: 'upstream',
            upstream: { name: 'base', node_id: 'revenue' },
            inputs: [],
          },
          {
            id: 'total',
            title: 'Total',
            kind: 'collect',
            final: true,
            inputs: [
              {
                name: 'revenue',
                schema: { type: 'number' },
                required: true,
                source: { node_id: 'base', field: 'output.annual_revenue' },
              },
            ],
          },
        ],
      };
    };

    const caseOf = async (args: {
      playbook: string;
      actorId: string;
      upstreams?: Record<string, string>;
    }) => {
      seq += 1;
      const res = await createPlaybookCase({
        client: admin(),
        playbookId: args.playbook,
        body: {
          subject: `bound-${seq}`,
          actor_id: args.actorId,
          ...(args.upstreams ? { upstreams: args.upstreams } : {}),
        },
      });
      expect(res.status).toBe(201);
      return res.body.id as string;
    };

    const newActor = async () => {
      seq += 1;
      return (
        await created('/api/v1/actors', {
          project_id: projectId,
          name: `bound-${seq}`,
        })
      ).id;
    };

    beforeAll(async () => {
      downstreamId = (
        await created('/api/v1/playbooks', {
          policy_ids: await testGrant({ token: adminToken }),
          project_id: projectId,
          name: 'downstream',
          definition: downstreamDefinition(),
        })
      ).id;
    });

    test("deletes the actor's own downstream case before its upstream", async () => {
      const actorId = await newActor();
      const upstream = await caseOf({ playbook: playbookId, actorId });
      const downstream = await caseOf({
        playbook: downstreamId,
        actorId,
        upstreams: { base: upstream },
      });

      const res = await admin().delete(`/api/v1/actors/${actorId}`);

      expect(res.status).toBe(200);
      expect(res.body.removed.playbook_cases).toBe(2);
      for (const id of [upstream, downstream]) {
        expect((await admin().get(`/api/v1/playbook-cases/${id}`)).status).toBe(
          404
        );
      }
    });
  });

  test('an actor owning nothing answers every count as zero', async () => {
    const { id } = await created('/api/v1/actors', {
      project_id: projectId,
      name: 'bare',
    });

    const res = await admin().delete(`/api/v1/actors/${id}`);

    expect(res.status).toBe(200);
    expect(Object.values(res.body.removed)).toEqual(
      Object.values(res.body.removed).map(() => {
        return 0;
      })
    );
  });

  test('without the permission the actor and its items stay', async () => {
    const owned = await ownEverything();

    const res = await authenticatedTestClient(noPermToken).delete(
      `/api/v1/actors/${owned.actorId}`
    );

    expect(res.status).toBe(404);
    expect(await remaining(owned)).toHaveLength(8);
  });

  test('unauthenticated is 401', async () => {
    const owned = await ownEverything();

    const res = await testClient.delete(`/api/v1/actors/${owned.actorId}`);

    expect(res.status).toBe(401);
  });
});
