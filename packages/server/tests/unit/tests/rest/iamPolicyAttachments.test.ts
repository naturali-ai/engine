import crypto from 'node:crypto';

import {
  parseIamRegistrationConfig,
  registerIamRegistrations,
  unregisterIamRegistrations,
} from 'src/lib/iamRegistrations';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { authenticatedTestClient, testClient } from '../../testClient';

const WRITE = 'channels:UpdateChannel';
const READ_AGENTS = { effect: 'Allow', action: ['agents:ListAgents'] };
const READ_DOCS = { effect: 'Allow', action: ['documents:GetDocument'] };
const WRITE_CHANNELS = { effect: 'Allow', action: ['channels:*'] };
const WRITE_POLICIES = { effect: 'Allow', action: ['policies:*'] };

const OBO = 'X-Naturali-Engine-On-Behalf-Of';

describe('a front end’s resource', () => {
  let turn: AgentToolTurn;
  let projectId: string;
  let otherProjectId: string;
  let fullKey: string;
  let docsPolicy: string;
  let assertionOf: (credential: string) => Promise<string>;
  let next = 0;
  const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;

  const createPolicy = async (args: {
    statement: unknown[];
    project?: string;
  }) => {
    const res = await turn
      .api()
      .post('/api/v1/policies')
      .send({
        project_id: args.project ?? projectId,
        document: { statement: args.statement },
      });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const mintKey = async (statement?: unknown[]) => {
    const res = await turn
      .api()
      .post('/api/v1/api-keys')
      .send({
        name: 'writer',
        project_id: projectId,
        ...(statement
          ? { policy_ids: [await createPolicy({ statement })] }
          : {}),
      });
    expect(res.status).toBe(201);
    return res.body.key as string;
  };

  const mintToken = async (body: Record<string, unknown>) => {
    const res = await authenticatedTestClient(fullKey)
      .post('/api/v1/iam/tokens')
      .send(body);
    expect(res.status).toBe(201);
    return res.body.token as string;
  };

  const channel = (id?: string, project = projectId) => {
    next += 1;
    return `srn:project/${project}/channel/${id ?? `ch_${next}`}`;
  };

  const attach = (args: {
    credential: string;
    resource: string;
    policyIds: unknown;
    action?: string;
    assertion?: string;
  }) => {
    const request = authenticatedTestClient(args.credential)
      .put('/api/v1/iam/policy-attachments')
      .send({
        action: args.action ?? WRITE,
        resource: args.resource,
        policy_ids: args.policyIds,
      });
    if (args.assertion) request.set(OBO, args.assertion);
    return request;
  };

  beforeAll(async () => {
    registerIamRegistrations({
      registrations: parseIamRegistrationConfig({
        config: {
          types: [{ type: 'channel', parents: ['project'], tagged: true }],
          modules: [
            {
              module: 'channels',
              resource_types: ['channel'],
              actions: [{ action: WRITE }, { action: 'channels:GetChannel' }],
            },
          ],
        },
        source: 'test',
      }),
    });
    const pair = crypto.generateKeyPairSync('ed25519');
    process.env.TOOL_ASSERTION_PRIVATE_KEY = pair.privateKey
      .export({ type: 'pkcs8', format: 'pem' })
      .toString();
    turn = await startAgentToolTurn({ prefix: 'polatt' });
    projectId = turn.projectId;
    const other = await turn
      .api()
      .post('/api/v1/projects')
      .send({ name: turn.unique('other') });
    otherProjectId = other.body.id;
    fullKey = await mintKey();
    docsPolicy = await createPolicy({ statement: [READ_DOCS] });

    const mcpPath = `/${turn.unique('mcp')}`;
    turn.target.reply(mcpPath, (body) => {
      const result =
        body.method === 'tools/list'
          ? { tools: [{ name: 'echo' }] }
          : { content: [{ type: 'text', text: '{"ok":true}' }] };
      return { body: { jsonrpc: '2.0', id: body.id, result } };
    });
    const tool = await turn.createTool({
      type: 'mcp',
      execute: undefined,
      parameters: undefined,
      mcp: { url: `${turn.target.baseUrl}${mcpPath}` },
    });
    assertionOf = async (credential) => {
      const res = await authenticatedTestClient(credential)
        .post(`/api/v1/tools/${tool.id}/call`)
        .send({ action: 'echo', input: {} });
      expect(res.status).toBe(200);
      const calls = turn.target.requestsAt(mcpPath).filter((request) => {
        return request.body.method === 'tools/call';
      });
      return calls.at(-1)!.headers[
        'x-naturali-engine-tool-assertion'
      ] as string;
    };
  });

  afterAll(async () => {
    if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
    else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
    unregisterIamRegistrations({ modules: ['channels'], types: ['channel'] });
    await turn.close();
  });

  describe('PUT /api/v1/iam/policy-attachments', () => {
    test('records the policies of a writer that holds them', async () => {
      const resource = channel();
      const res = await attach({
        credential: await mintKey([WRITE_CHANNELS, READ_DOCS]),
        resource,
        policyIds: [docsPolicy],
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ resource, policy_ids: [docsPolicy] });
    });

    test('refuses a grant the writer does not hold, naming it', async () => {
      const res = await attach({
        credential: await mintKey([WRITE_CHANNELS, READ_AGENTS]),
        resource: channel(),
        policyIds: [docsPolicy],
      });
      expect(res.status).toBe(403);
      expect(res.body.error).toMatchObject({
        code: 'POLICY_GRANT_NOT_HELD',
        meta: {
          ungranted: [
            { policy_id: docsPolicy, action: 'documents:GetDocument' },
          ],
        },
      });
    });

    test('checks a writer again when it writes the same list', async () => {
      const resource = channel();
      const first = { resource, policyIds: [docsPolicy] };
      expect((await attach({ credential: fullKey, ...first })).status).toBe(
        200
      );
      const narrow = await mintKey([WRITE_CHANNELS]);
      expect((await attach({ credential: narrow, ...first })).status).toBe(403);
    });

    test('holds an IAM token to its bound', async () => {
      const token = await mintToken({
        policy: { statement: [WRITE_CHANNELS] },
      });
      const args = { resource: channel(), policyIds: [docsPolicy] };
      const res = await attach({ credential: token, ...args });
      expect(res.body.error.code).toBe('POLICY_GRANT_NOT_HELD');
    });

    test('holds a tool server to the call it acts on behalf of', async () => {
      const narrow = await mintToken({
        policy: {
          statement: [
            WRITE_CHANNELS,
            { effect: 'Allow', action: ['tools:CallTool'] },
          ],
        },
      });
      const args = { resource: channel(), policyIds: [docsPolicy] };
      const refused = await attach({
        credential: fullKey,
        assertion: await assertionOf(narrow),
        ...args,
      });
      expect(refused.body.error.code).toBe('POLICY_GRANT_NOT_HELD');
      const held = await attach({
        credential: fullKey,
        assertion: await assertionOf(fullKey),
        ...args,
      });
      expect(held.status).toBe(200);
    });

    test('needs the action it names on the resource', async () => {
      const res = await attach({
        credential: await mintKey([
          READ_DOCS,
          { effect: 'Allow', action: ['channels:GetChannel'] },
        ]),
        resource: channel(),
        policyIds: [docsPolicy],
      });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
    });

    test('refuses a policy that is missing or of another project', async () => {
      const elsewhere = await createPolicy({
        statement: [READ_DOCS],
        project: otherProjectId,
      });
      const args = { credential: fullKey, resource: channel() };
      const missing = await attach({ ...args, policyIds: ['pol_missing'] });
      expect(missing.body.error.code).toBe('POLICY_NOT_FOUND');
      const outside = await attach({ ...args, policyIds: [elsewhere] });
      expect(outside.body.error.code).toBe('POLICY_OUTSIDE_PROJECT');
    });

    test.each([
      ['a built-in action', { action: 'agents:UpdateAgent' }],
      ['an unknown action', { action: 'channels:Nothing' }],
      ['a list that is none', { policyIds: 'pol_1' }],
      ['no list', { policyIds: undefined }],
    ])('%s is 400', async (_name, change) => {
      const res = await attach({
        credential: fullKey,
        resource: channel(),
        policyIds: [docsPolicy],
        ...change,
      });
      expect(res.status).toBe(400);
    });

    test('a name of no one resource is 400', async () => {
      for (const resource of [
        `srn:project/${projectId}/channel`,
        `srn:project/${projectId}`,
        channel('c'.repeat(1024)),
      ]) {
        const args = { credential: fullKey, policyIds: [docsPolicy] };
        expect((await attach({ ...args, resource })).status).toBe(400);
      }
    });

    test('a key of another project is refused', async () => {
      const res = await attach({
        credential: fullKey,
        resource: channel('ch_x', otherProjectId),
        policyIds: [docsPolicy],
      });
      expect(res.status).toBe(403);
    });

    test('without a credential is 401', async () => {
      const res = await testClient
        .put('/api/v1/iam/policy-attachments')
        .send({});
      expect(res.status).toBe(401);
    });
  });

  describe('a policy a recorded resource carries', () => {
    test('is widened only by who holds the new grants', async () => {
      const policy = await createPolicy({ statement: [READ_DOCS] });
      await attach({
        credential: fullKey,
        resource: channel(),
        policyIds: [policy],
      });
      const widen = (credential: string) => {
        return authenticatedTestClient(credential)
          .put(`/api/v1/policies/${policy}`)
          .send({ document: { statement: [READ_DOCS, READ_AGENTS] } });
      };
      const refused = await widen(await mintKey([WRITE_POLICIES, READ_DOCS]));
      expect(refused.status).toBe(403);
      expect(refused.body.error.code).toBe('POLICY_GRANT_NOT_HELD');
      expect((await widen(fullKey)).status).toBe(200);
    });

    test('is deleted only once nothing carries it', async () => {
      const policy = await createPolicy({ statement: [READ_DOCS] });
      const resource = channel();
      await attach({ credential: fullKey, resource, policyIds: [policy] });
      const remove = () => {
        return authenticatedTestClient(fullKey).delete(
          `/api/v1/policies/${policy}`
        );
      };
      const refused = await remove();
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatchObject({
        code: 'POLICY_HAS_DEPENDENTS',
        meta: {
          policy_attachments: 1,
          policy_attachment_sample: [resource],
        },
      });

      const cleared = await attach({
        credential: await mintKey([WRITE_CHANNELS]),
        resource,
        policyIds: [],
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body).toEqual({ resource, policy_ids: [] });
      expect((await remove()).status).toBe(204);
    });
  });

  describe('GET /api/v1/iam/caller', () => {
    const PRINCIPAL = { type: 'channel_run', id: 'run_1' };
    const callerOf = (credential: string, assertion?: string) => {
      const request =
        authenticatedTestClient(credential).get('/api/v1/iam/caller');
      if (assertion) request.set(OBO, assertion);
      return request;
    };

    test('names no principal for a plain key', async () => {
      const res = await callerOf(fullKey);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ acts_for: null });
    });

    test('names a token’s principal, and the one an assertion carries', async () => {
      const token = await mintToken({ principal: PRINCIPAL });
      expect((await callerOf(token)).body).toEqual({ acts_for: PRINCIPAL });
      const res = await callerOf(fullKey, await assertionOf(token));
      expect(res.body).toEqual({ acts_for: PRINCIPAL });
    });

    test('refuses an assertion of another project', async () => {
      const token = await mintToken({ principal: PRINCIPAL });
      const key = await turn
        .api()
        .post('/api/v1/api-keys')
        .send({ name: 'other', project_id: otherProjectId });
      const res = await callerOf(key.body.key, await assertionOf(token));
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('ON_BEHALF_OF_INVALID');
    });

    test('without a credential is 401', async () => {
      expect((await testClient.get('/api/v1/iam/caller')).status).toBe(401);
    });
  });
});
