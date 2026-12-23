import crypto from 'node:crypto';

import {
  parseIamRegistrationConfig,
  registerIamRegistrations,
  unregisterIamRegistrations,
} from 'src/lib/iamRegistrations';
import { findPolicyDeletionBlocker } from 'src/lib/policies';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { authenticatedTestClient, testClient } from '../../testClient';

const WRITE = 'relays:UpdateRelay';
const READ_AGENTS = { effect: 'Allow', action: ['agents:ListAgents'] };
const READ_DOCS = { effect: 'Allow', action: ['documents:GetDocument'] };
const WRITE_RELAYS = { effect: 'Allow', action: ['relays:*'] };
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

  const relay = (id?: string, project = projectId) => {
    next += 1;
    return `srn:project/${project}/relay/${id ?? `rly_${next}`}`;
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
          types: [{ type: 'relay', parents: ['project'], tagged: true }],
          modules: [
            {
              module: 'relays',
              resource_types: ['relay'],
              actions: [{ action: WRITE }, { action: 'relays:GetRelay' }],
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
    unregisterIamRegistrations({ modules: ['relays'], types: ['relay'] });
    await turn.close();
  });

  describe('PUT /api/v1/iam/policy-attachments', () => {
    test('records the policies of a writer that holds them', async () => {
      const resource = relay();
      const res = await attach({
        credential: await mintKey([WRITE_RELAYS, READ_DOCS]),
        resource,
        policyIds: [docsPolicy],
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ resource, policy_ids: [docsPolicy] });
    });

    test('refuses a grant the writer does not hold, naming it', async () => {
      const res = await attach({
        credential: await mintKey([WRITE_RELAYS, READ_AGENTS]),
        resource: relay(),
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
      const resource = relay();
      const first = { resource, policyIds: [docsPolicy] };
      expect((await attach({ credential: fullKey, ...first })).status).toBe(
        200
      );
      const narrow = await mintKey([WRITE_RELAYS]);
      expect((await attach({ credential: narrow, ...first })).status).toBe(403);
    });

    test('holds an IAM token to its bound', async () => {
      const token = await mintToken({
        policy: { statement: [WRITE_RELAYS] },
      });
      const args = { resource: relay(), policyIds: [docsPolicy] };
      const res = await attach({ credential: token, ...args });
      expect(res.body.error.code).toBe('POLICY_GRANT_NOT_HELD');
    });

    test('holds a tool server to the call it acts on behalf of', async () => {
      const narrow = await mintToken({
        policy: {
          statement: [
            WRITE_RELAYS,
            { effect: 'Allow', action: ['tools:CallTool'] },
          ],
        },
      });
      const args = { resource: relay(), policyIds: [docsPolicy] };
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
          { effect: 'Allow', action: ['relays:GetRelay'] },
        ]),
        resource: relay(),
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
      const args = { credential: fullKey, resource: relay() };
      const missing = await attach({ ...args, policyIds: ['pol_missing'] });
      expect(missing.body.error.code).toBe('POLICY_NOT_FOUND');
      const outside = await attach({ ...args, policyIds: [elsewhere] });
      expect(outside.body.error.code).toBe('POLICY_OUTSIDE_PROJECT');
    });

    test.each([
      ['a built-in action', { action: 'agents:UpdateAgent' }],
      ['an unknown action', { action: 'relays:Nothing' }],
      ['a list that is none', { policyIds: 'pol_1' }],
      ['no list', { policyIds: undefined }],
    ])('%s is 400', async (_name, change) => {
      const res = await attach({
        credential: fullKey,
        resource: relay(),
        policyIds: [docsPolicy],
        ...change,
      });
      expect(res.status).toBe(400);
    });

    test('a name of no one resource is 400', async () => {
      for (const resource of [
        `srn:project/${projectId}/relay`,
        `srn:project/${projectId}`,
        relay('c'.repeat(1024)),
      ]) {
        const args = { credential: fullKey, policyIds: [docsPolicy] };
        expect((await attach({ ...args, resource })).status).toBe(400);
      }
    });

    test('a key of another project is refused', async () => {
      const res = await attach({
        credential: fullKey,
        resource: relay('rly_x', otherProjectId),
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
        resource: relay(),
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

    test('is held by no resource torn down along with it', async () => {
      const policyId = await createPolicy({ statement: [READ_DOCS] });
      const resource = relay('rly_torn_down');
      const res = await attach({
        credential: fullKey,
        resource,
        policyIds: [policyId],
      });
      expect(res.status).toBe(200);
      const blockerAmong = (ids: string[]) => {
        return findPolicyDeletionBlocker({
          policyId,
          alsoDeleting: new Set(ids),
        });
      };
      expect(await blockerAmong(['rly_other', projectId])).toMatchObject({
        code: 'POLICY_HAS_DEPENDENTS',
        meta: { policy_attachment_sample: [resource] },
      });
      expect(await blockerAmong(['rly_torn_down'])).toBeNull();
    });

    test('is deleted only once nothing carries it', async () => {
      const policy = await createPolicy({ statement: [READ_DOCS] });
      const resource = relay();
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
        credential: await mintKey([WRITE_RELAYS]),
        resource,
        policyIds: [],
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body).toEqual({ resource, policy_ids: [] });
      expect((await remove()).status).toBe(204);
    });
  });

  describe('GET /api/v1/iam/caller', () => {
    const PRINCIPAL = { type: 'relay_run', id: 'run_1' };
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
