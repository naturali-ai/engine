import { identifiedPrincipal } from 'src/lib/identifiedPrincipal';
import type { OnBehalfOf } from 'src/lib/onBehalfOf';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { conformanceKind, levelConfig } from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

let seq = 0;
const unique = (prefix: string) => {
  seq += 1;
  return `${prefix}:${seq}`;
};

/** What a key says of who acts with it, beyond being its owner's. */
describe('A key an admin vouches for', () => {
  let projectId: string;
  let adminToken: string;
  let userToken: string;
  let userId: string;

  beforeAll(async () => {
    ({ projectId, adminToken, userToken, userId } = await setupProjectWithUsers(
      {
        prefix: 'vouchedkeys',
        policyActions: ['observations:CreateObservation'],
      }
    ));
  }, 60_000);

  const post = (path: string, body: object, token: string) => {
    return authenticatedTestClient(token).post(`/api/v1${path}`).send(body);
  };

  const created = async (request: ReturnType<typeof post>) => {
    const { status, body } = await request;
    expect({ status, error: body.error }).toEqual({ status: 201 });
    return body;
  };

  test('403 unless an admin says a key is a service or a trusted issuer', async () => {
    for (const vouch of [
      { service: 'meter' },
      { service: null },
      { trusted_issuer: true },
      { trusted_issuer: false },
    ]) {
      const body = { name: unique('key'), project_id: projectId, ...vouch };
      const res = await post('/api-keys', body, userToken);
      expect([res.status, res.body.error.code]).toEqual([
        403,
        'ADMIN_CREDENTIAL_REQUIRED',
      ]);
    }
    const own = await created(
      post('/api-keys', { name: 'own', project_id: projectId }, userToken)
    );
    expect(own).toMatchObject({ service: null, trusted_issuer: false });
    const path = `/api/v1/api-keys/${own.id}`;
    const update = await authenticatedTestClient(userToken)
      .patch(path)
      .send({ service: 'meter' });
    expect([update.status, update.body.error.code]).toEqual([
      403,
      'ADMIN_CREDENTIAL_REQUIRED',
    ]);

    const byAdmin = await authenticatedTestClient(adminToken)
      .patch(path)
      .send({ service: 'meter', trusted_issuer: true });
    expect(byAdmin.body).toMatchObject({
      service: 'meter',
      trusted_issuer: true,
      user_id: userId,
    });
  });

  /** What the token of a key says of `principal`, as an observer. */
  const observerOf = async (args: {
    principal: { type: string; id: string };
    vouch: object;
  }) => {
    const key = await created(
      post(
        '/api-keys',
        { name: unique('issuer'), project_id: projectId, ...args.vouch },
        adminToken
      )
    );
    const minted = await created(
      post('/iam/tokens', { principal: args.principal }, key.key)
    );
    const { observer } = await created(
      post(
        '/observations',
        {
          project_id: projectId,
          subject: unique('who'),
          name: 'who',
          value: 1,
          observed_at: new Date().toISOString(),
        },
        minted.token
      )
    );
    return { observer, keyId: key.id };
  };

  test.each([
    ['user', 'human', 'someone'],
    ['oauth_grant', 'agent', 'someone'],
    ['api_key', 'agent', 'someone'],
    ['service', 'service', 'service:someone'],
  ])(
    'the token of a trusted issuer for a %s is a %s',
    async (type, kind, identity) => {
      const principal = { type, id: 'someone' };
      const { observer } = await observerOf({
        principal,
        vouch: { trusted_issuer: true },
      });
      expect(observer).toEqual({ ...principal, kind, identity });
    }
  );

  test.each<[string, object, string]>([
    ['of a common key', {}, 'user'],
    ['of a service', { service: 'meter' }, 'user'],
    ['for what no issuer vouches', { trusted_issuer: true }, 'channel'],
  ])('a token %s is an agent of its key', async (_, vouch, type) => {
    const { observer, keyId } = await observerOf({
      principal: { type, id: 'someone' },
      vouch,
    });
    expect(observer).toMatchObject({
      type: 'api_key',
      id: keyId,
      kind: 'agent',
    });
  });

  test('two keys of one service are one observer', async () => {
    const subject = unique('who');
    const streams = [];
    for (const seconds of [2, 1]) {
      const { key } = await created(
        post(
          '/api-keys',
          { name: 'meter', project_id: projectId, service: 'meter' },
          adminToken
        )
      );
      const { stream_id, observer } = await created(
        post(
          '/observations',
          {
            project_id: projectId,
            subject,
            name: 'who',
            value: 1,
            observed_at: new Date(Date.now() - seconds * 1000).toISOString(),
          },
          key
        )
      );
      expect(observer).toEqual({
        type: 'service',
        id: 'meter',
        kind: 'service',
        identity: 'service:meter',
      });
      streams.push(stream_id);
    }
    expect(streams[0]).toBe(streams[1]);
  });

  test('an event is of who its token acts for, and nobody else repeats it', async () => {
    const project = { project_id: projectId };
    const content = conformanceKind('level');
    await created(
      post('/supervision-kinds', { ...project, content }, adminToken)
    );
    const { id: keyId, key } = await created(
      post('/api-keys', { name: 'closer', ...project }, adminToken)
    );
    const { publicId } = decodeJwtClaims(adminToken);
    const person = { type: 'user', id: String(publicId) };
    const config = levelConfig({ subject: unique('item'), person });
    const provisioner = [person, { type: 'api_key', id: keyId }];
    Object.assign(Object(config.roles), { provisioner });
    const kind = { key: 'level', version: 1 };
    const { id } = await created(
      post('/supervisions', { ...project, kind, config }, adminToken)
    );

    const closedFor = async (name: string) => {
      const principal = { type: 'user', id: name };
      const { token } = await created(post('/iam/tokens', { principal }, key));
      const event = { id: 'end', type: 'close' };
      const body = { event, expected_generation: 0 };
      return post(`/supervisions/${id}/events`, body, token);
    };
    const { body } = await closedFor('ana');
    expect(body.record.event.principal).toMatchObject({
      id: keyId,
      acts_for: { type: 'user', id: 'ana' },
    });
    expect((await closedFor('ana')).body.replayed).toBe(true);
    const other = await closedFor('bia');
    expect([other.status, other.body.error.code]).toEqual([
      409,
      'SUPERVISION_EVENT_REUSED',
    ]);
  });

  test('403 for who clears what an admin said, and it stays', async () => {
    const own = await created(
      post('/api-keys', { name: 'own', project_id: projectId }, userToken)
    );
    const path = `/api/v1/api-keys/${own.id}`;
    const said = { service: 'meter', trusted_issuer: true };
    await authenticatedTestClient(adminToken).patch(path).send(said);
    for (const cleared of [{ service: null }, { trusted_issuer: false }]) {
      const res = await authenticatedTestClient(userToken)
        .patch(path)
        .send(cleared);
      expect([res.status, res.body.error.code]).toEqual([
        403,
        'ADMIN_CREDENTIAL_REQUIRED',
      ]);
    }
    const { body } = await authenticatedTestClient(userToken).get(path);
    expect(body).toMatchObject(said);
  });

  test('what a service sets in motion is an agent of its owner', async () => {
    const key = await created(
      post('/api-keys', { name: 'meter', service: 'meter' }, adminToken)
    );
    const caller = {
      terms: { principal: { type: 'api_key' as const, id: String(key.id) } },
      principalKind: 'agent' as const,
      publicId: String(key.user_id),
    };
    expect((await identifiedPrincipal(caller)).kind).toBe('service');
    for (const inMotion of [
      { work: { trigger: null, work: null } },
      { onBehalfOf: {} as OnBehalfOf },
    ]) {
      const principal = await identifiedPrincipal({ ...caller, ...inMotion });
      expect(principal).toEqual({
        type: 'api_key',
        id: key.id,
        kind: 'agent',
        identity: key.user_id,
      });
    }
  });
});
