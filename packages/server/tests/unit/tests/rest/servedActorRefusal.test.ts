import crypto from 'node:crypto';

import { app } from 'src/app';
import { db } from 'src/db';
import { actorTokenAudience } from 'src/lib/actorIssuer';
import { dispatchApiRequest } from 'src/lib/inProcessApi';
import { getMergedOpenApiSpec } from 'src/lib/openapiSpec';
import request from 'supertest';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import {
  authenticatedTestClient,
  testClient,
  workAuthorityOf,
} from '../../testClient';

const EXTENSION = 'x-naturali-engine-served-actor';
const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
type Method = (typeof METHODS)[number];

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null;
};

/** Every operation declared `refused`, with a concrete path. */
const refusedOperations = (): [Method, string][] => {
  return Object.entries(getMergedOpenApiSpec().paths).flatMap(
    ([template, item]) => {
      return METHODS.flatMap((method): [Method, string][] => {
        const operation = isRecord(item) ? item[method] : undefined;
        return isRecord(operation) && operation[EXTENSION] === 'refused'
          ? [[method, template.replace(/\{\w+\}/g, 'any')]]
          : [];
      });
    }
  );
};

/**
 * A request serving an actor reaches only operations that state how they
 * confine it (`middleware/servedActor.ts`).
 */
describe('Operations closed to a request serving an actor', () => {
  let adminToken: string;
  let projectId: string;
  let actorId: string;
  let actorToken: string;

  beforeAll(async () => {
    process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
      .generateKeyPairSync('ed25519')
      .privateKey.export({ type: 'pkcs8', format: 'pem' })
      .toString();
    const setup = await setupProjectWithUsers({
      prefix: 'servedactorrefusal',
      policyActions: [],
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    const admin = authenticatedTestClient(adminToken);
    const actor = await admin
      .post('/api/v1/actors')
      .send({ project_id: projectId, name: 'A' });
    actorId = actor.body.id;
    const policy = await admin.post('/api/v1/policies').send({
      project_id: projectId,
      document: { statement: [{ effect: 'Allow', action: ['*'] }] },
    });
    expect(policy.status).toBe(201);
    const minted = await admin.post('/api/v1/actor-tokens').send({
      actor_id: actorId,
      audience: actorTokenAudience(),
      policy_ids: [policy.body.id],
    });
    expect(minted.status).toBe(201);
    actorToken = minted.body.access_token;
  });

  test.each(refusedOperations())('%s %s is 403', async (method, path) => {
    const res = await authenticatedTestClient(actorToken)[method](path);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('SERVED_ACTOR_REFUSED');
    expect(res.body.error.meta).toEqual({ actor_id: actorId });
  });

  test('the refusal names the route under the deployment prefix', async () => {
    process.env.NATURALI_ENGINE_ROUTE_PREFIX = '/x';
    try {
      const res = await authenticatedTestClient(actorToken).get(
        '/api/v1/trigger-firings'
      );
      expect(res.body.error.code).toBe('SERVED_ACTOR_REFUSED');
      expect(res.body.error.message).toMatch(/^GET \/x\/trigger-firings /);
    } finally {
      delete process.env.NATURALI_ENGINE_ROUTE_PREFIX;
    }
  });

  test('a HEAD is refused as its GET', async () => {
    const res = await request(app.callback())
      .head('/api/v1/activity')
      .set('Authorization', `Bearer ${actorToken}`);
    expect(res.status).toBe(403);
  });

  describe('an operation stating no confinement', () => {
    let operation: Record<string, unknown>;

    beforeEach(() => {
      const item = getMergedOpenApiSpec().paths['/api/v1/workflows'];
      if (!isRecord(item) || !isRecord(item.get)) throw new Error('no GET');
      operation = item.get;
    });
    afterEach(() => {
      operation[EXTENSION] = 'shared';
    });

    test.each([undefined, 'everyone'])('%p is refused', async (stated) => {
      operation[EXTENSION] = stated;
      const res =
        await authenticatedTestClient(actorToken).get('/api/v1/workflows');
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('SERVED_ACTOR_REFUSED');
    });
  });

  test('a registered route no spec documents is refused', async () => {
    const res = await authenticatedTestClient(actorToken).get(
      '/api/v1/openapi.json'
    );
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('SERVED_ACTOR_REFUSED');
  });

  test('an operation declared shared answers', async () => {
    const res =
      await authenticatedTestClient(actorToken).get('/api/v1/workflows');
    expect(res.status).toBe(200);
  });

  test('a builtin call of work serving an actor crosses the same refusal', async () => {
    const user = await db.User.findOne({
      where: { username: 'servedactorrefusaladmin' },
    });
    const authority = workAuthorityOf({
      project: projectId,
      user: user!.publicId,
    });
    const call = (actor: string | null) => {
      return dispatchApiRequest({
        method: 'get',
        path: '/api/v1/activity',
        as: { authority, actor, generation: null },
      });
    };
    const served = await call(actorId);
    expect(served.status).toBe(403);
    expect(served.body).toMatchObject({
      error: { code: 'SERVED_ACTOR_REFUSED' },
    });
    expect((await call(null)).status).toBe(200);
  });

  test('an MCP tool call crosses the same refusal', async () => {
    const res = await testClient
      .post('/mcp')
      .set('Authorization', `Bearer ${actorToken}`)
      .set('Accept', 'application/json, text/event-stream')
      .send({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'call',
          arguments: { name: 'list-activity', arguments: {} },
        },
      });
    expect(JSON.stringify(res.body) + res.text).toContain(
      'SERVED_ACTOR_REFUSED'
    );
  });

  test('a credential serving no actor keeps every operation', async () => {
    const res =
      await authenticatedTestClient(adminToken).get('/api/v1/activity');
    expect(res.status).toBe(200);
  });
});
