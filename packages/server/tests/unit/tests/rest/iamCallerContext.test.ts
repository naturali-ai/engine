import { signToken } from 'src/lib/signedTokens';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, loginAs, testClient } from '../../testClient';

/**
 * `iam:CallerContext/<key>` holds what the operator asserts about a call made
 * with a tenant's project key: only an unrestricted credential mints the
 * context token, and the header carrying it is read only from a credential of
 * the project the token names.
 */
const HEADER = 'X-Naturali-Engine-Caller-Context';
const ROUTE = '/api/v1/iam/caller-context-tokens';

describe('iam:CallerContext', () => {
  let adminToken: string;
  let projectId: string;
  let otherProjectId: string;
  /** A project key whose writes of actors are denied outside the product. */
  let deniedKey: string;
  /** A project key allowed actors only through a product matching `dev*`. */
  let likeKey: string;
  /** A project key whose actor writes need the product to equal `devanity`. */
  let equalsKey: string;

  const as = (token: string) => {
    return authenticatedTestClient(token);
  };

  const mint = (args: {
    token: string;
    project?: string;
    context?: unknown;
    expires_in?: unknown;
  }) => {
    return as(args.token)
      .post(ROUTE)
      .send({
        project_id: args.project ?? projectId,
        context: args.context ?? { product: 'devanity' },
        ...(args.expires_in === undefined
          ? {}
          : { expires_in: args.expires_in }),
      });
  };

  const contextToken = async (context: Record<string, string>) => {
    const res = await mint({ token: adminToken, context });
    expect(res.status).toBe(201);
    return res.body.token as string;
  };

  const createActor = (key: string, header?: string) => {
    const request = as(key).post('/api/v1/actors');
    if (header !== undefined) request.set(HEADER, header);
    return request.send({ project_id: projectId, name: 'ctx actor' });
  };

  const keyFor = async (args: { username: string; statement: object[] }) => {
    const password = `${args.username}pass`;
    const user = await as(adminToken)
      .post('/api/v1/users')
      .send({ username: args.username, password });
    const policy = await as(adminToken)
      .post('/api/v1/policies')
      .send({ document: { statement: args.statement } });
    expect(policy.status).toBe(201);
    await as(adminToken)
      .put(`/api/v1/users/${user.body.id}/policies`)
      .send({ policy_ids: [policy.body.id] });
    const login = await loginAs(args.username, password);
    const key = await as(login)
      .post('/api/v1/api-keys')
      .send({ name: `${args.username} key`, project_id: projectId });
    expect(key.status).toBe(201);
    return key.body.key as string;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'callerctx',
      policyActions: [],
      createOtherProject: true,
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    projectId = setup.projectId;
    otherProjectId = setup.otherProjectId!;
    const project = `srn:project/${projectId}`;
    deniedKey = await keyFor({
      username: 'callerctxdenied',
      statement: [
        { effect: 'Allow', action: ['*'], resource: [project] },
        {
          effect: 'Deny',
          action: ['actors:CreateActor'],
          condition: {
            StringNotEquals: { 'iam:CallerContext/product': 'devanity' },
          },
        },
      ],
    });
    likeKey = await keyFor({
      username: 'callerctxlike',
      statement: [
        { effect: 'Allow', action: ['api-keys:*'] },
        {
          effect: 'Allow',
          action: ['actors:*'],
          resource: [project],
          condition: { StringLike: { 'iam:CallerContext/product': 'dev*' } },
        },
      ],
    });
    equalsKey = await keyFor({
      username: 'callerctxequals',
      statement: [
        { effect: 'Allow', action: ['api-keys:*'] },
        {
          effect: 'Allow',
          action: ['actors:*'],
          resource: [project],
          condition: {
            StringEquals: { 'iam:CallerContext/product': 'devanity' },
          },
        },
      ],
    });
  });

  describe('POST /api/v1/iam/caller-context-tokens', () => {
    test('mints a token for an unrestricted credential', async () => {
      const res = await mint({ token: adminToken });
      expect(res.status).toBe(201);
      expect(typeof res.body.token).toBe('string');
      expect(res.body.project_id).toBe(projectId);
      expect(res.body.context).toEqual({ product: 'devanity' });
      expect(Date.parse(res.body.expires_at)).toBeGreaterThan(Date.now());
    });

    test('expires after the expires_in it is given', async () => {
      const before = Date.now();
      const res = await mint({ token: adminToken, expires_in: 60 });
      expect(res.status).toBe(201);
      const expiresAt = Date.parse(res.body.expires_at);
      expect(expiresAt).toBeGreaterThanOrEqual(before + 59_000);
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + 60_000);
    });

    test('is 401 without a credential', async () => {
      const res = await testClient
        .post(ROUTE)
        .send({ project_id: projectId, context: { product: 'devanity' } });
      expect(res.status).toBe(401);
    });

    test('is 403 for a tenant project key', async () => {
      const res = await mint({ token: deniedKey });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_CREDENTIAL_REQUIRED');
    });

    test('is 403 for an admin key pinned to a project', async () => {
      const key = await as(adminToken)
        .post('/api/v1/api-keys')
        .send({ name: 'pinned admin key', project_id: projectId });
      expect(key.status).toBe(201);
      const res = await mint({ token: key.body.key });
      expect(res.status).toBe(403);
    });

    test('is 404 for a project that does not exist', async () => {
      const res = await mint({
        token: adminToken,
        project: 'proj_doesnotexist00000',
      });
      expect(res.status).toBe(404);
    });

    test.each([
      ['no entry', {}],
      ['a non-string value', { product: 1 }],
      ['an empty value', { product: '' }],
      ['a key outside the grammar', { 'pro/duct': 'devanity' }],
      ['not an object', ['devanity']],
    ])('is 400 for a context with %s', async (_label, context) => {
      const res = await mint({ token: adminToken, context });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('is 400 without project_id', async () => {
      const res = await as(adminToken)
        .post(ROUTE)
        .send({ context: { product: 'devanity' } });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test.each([[0], [3601], ['60']])(
      'is 400 for expires_in %p',
      async (expiresIn) => {
        const res = await mint({ token: adminToken, expires_in: expiresIn });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
    );
  });

  describe('a write with the project key', () => {
    test('passes a Deny conditioned on the asserted context', async () => {
      const header = await contextToken({ product: 'devanity' });
      const res = await createActor(deniedKey, header);
      expect(res.status).toBe(201);
      expect(res.body.id).toMatch(/^actor_/);
    });

    test('is denied with no asserted context', async () => {
      const res = await createActor(deniedKey);
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    test('is denied when a header only ends in Caller-Context', async () => {
      const header = await contextToken({ product: 'devanity' });
      const res = await as(deniedKey)
        .post('/api/v1/actors')
        .set('X-Other-Caller-Context', header)
        .send({ project_id: projectId, name: 'ctx actor' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    test('is denied under another product', async () => {
      const header = await contextToken({ product: 'experts' });
      const res = await createActor(deniedKey, header);
      expect(res.status).toBe(403);
    });

    test('is allowed by a StringLike Allow on the key', async () => {
      const header = await contextToken({ product: 'devanity' });
      const res = await createActor(likeKey, header);
      expect(res.status).toBe(201);
    });

    test('is not allowed by that Allow without the context', async () => {
      const res = await createActor(likeKey);
      expect(res.status).toBe(403);
    });

    test('is allowed by a StringEquals Allow on the key', async () => {
      const header = await contextToken({ product: 'devanity' });
      const res = await createActor(equalsKey, header);
      expect(res.status).toBe(201);
    });

    test('is not allowed by a StringEquals Allow on another value', async () => {
      const header = await contextToken({ product: 'devanityx' });
      const res = await createActor(equalsKey, header);
      expect(res.status).toBe(403);
    });
  });

  describe('a list with the project key', () => {
    test('reads the asserted context in its row filter', async () => {
      const header = await contextToken({ product: 'devanity' });
      const created = await createActor(likeKey, header);
      expect(created.status).toBe(201);
      const res = await as(likeKey)
        .get(`/api/v1/actors?project_id=${projectId}&limit=100`)
        .set(HEADER, header);
      expect(res.status).toBe(200);
      const ids = (res.body.data as { id: string }[]).map((actor) => {
        return actor.id;
      });
      expect(ids).toContain(created.body.id);
    });

    test('is refused without it', async () => {
      const res = await as(likeKey).get(
        `/api/v1/actors?project_id=${projectId}`
      );
      expect(res.status).toBe(403);
    });
  });

  describe('a context a tenant asserts', () => {
    test('is refused when the token names another project', async () => {
      const res = await mint({ token: adminToken, project: otherProjectId });
      expect(res.status).toBe(201);
      const write = await createActor(deniedKey, res.body.token);
      expect(write.status).toBe(400);
      expect(write.body.error.code).toBe('CALLER_CONTEXT_INVALID');
      expect(write.body.error.meta.reason).toBe('project');
    });

    test('is refused when the header is not a context token', async () => {
      const res = await createActor(deniedKey, 'devanity');
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('CALLER_CONTEXT_INVALID');
      expect(res.body.error.meta.reason).toBe('unverified');
    });

    test('is refused when the header is another kind of token', async () => {
      const forged = signToken({
        typ: 'causation',
        claims: { prj: projectId, ctx: { product: 'devanity' } },
        expiresInSeconds: 60,
      });
      const res = await createActor(deniedKey, forged);
      expect(res.status).toBe(400);
      expect(res.body.error.meta.reason).toBe('unverified');
    });

    test('is refused from a credential pinned to no project', async () => {
      const header = await contextToken({ product: 'devanity' });
      const res = await as(adminToken)
        .get(`/api/v1/actors?project_id=${projectId}`)
        .set(HEADER, header);
      expect(res.status).toBe(400);
      expect(res.body.error.meta.reason).toBe('project');
    });

    test('is never read from a check context', async () => {
      const res = await as(likeKey)
        .post('/api/v1/iam/check')
        .send({
          action: 'actors:CreateActor',
          resource: `srn:project/${projectId}/actor`,
          context: { keys: { 'iam:CallerContext/product': 'devanity' } },
        });
      expect(res.status).toBe(400);
    });

    test('is answered by iam/check from the header alone', async () => {
      const header = await contextToken({ product: 'devanity' });
      const res = await as(likeKey)
        .post('/api/v1/iam/check')
        .set(HEADER, header)
        .send({
          action: 'actors:CreateActor',
          resource: `srn:project/${projectId}/actor`,
        });
      expect(res.status).toBe(200);
      expect(res.body.allowed).toBe(true);
    });
  });
});
