import crypto from 'node:crypto';

import {
  registerBuiltinActionCatalog,
  resetBuiltinActionCatalog,
} from 'src/lib/builtinActionCatalog';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { createScopedPrincipal } from '../../fixtures/bootstrap';
import { offeredProperties, proposeCalls } from '../../fixtures/scriptedModel';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * Every `builtin` action, native (`list-agents`) or added by the deployment
 * (`read-note`, declaring `project_id`; `send-note`, declaring none), runs in
 * its tool's own project, on a direct call and in a generation: `project_id`
 * is hidden from the model and pinned, and a value naming another project is
 * refused.
 */
const NOTE_PATH = '/pinned-notes-mcp';
const READ_NOTE_SCHEMA = {
  type: 'object',
  properties: { project_id: { type: 'string' }, note_id: { type: 'string' } },
  required: ['project_id', 'note_id'],
};
const SEND_NOTE_SCHEMA = {
  type: 'object',
  properties: { text: { type: 'string' } },
  required: ['text'],
};

let turn: AgentToolTurn;
let otherProjectId: string;
let granteeProjectId: string;
let granteeKey: string;
let agentInProject: string;
let agentInOther: string;
let noCallToken: string;
const savedKey = process.env.TOOL_ASSERTION_PRIVATE_KEY;

const admin = () => {
  return authenticatedTestClient(turn.adminToken);
};

const createTool = async (body: Record<string, unknown>) => {
  const res = await admin()
    .post('/api/v1/tools')
    .send({
      project_id: turn.projectId,
      name: turn.unique('pinned'),
      type: 'builtin',
      ...body,
    });
  expect(res.status).toBe(201);
  return { id: res.body.id as string, name: res.body.name as string };
};

const callTool = (args: {
  toolId: string;
  action: string;
  input: Record<string, unknown>;
}) => {
  return admin()
    .post(`/api/v1/tools/${args.toolId}/call`)
    .send({ action: args.action, input: args.input });
};

const noteCalls = () => {
  return turn.target.requestsAt(NOTE_PATH).filter((request) => {
    return request.body.method === 'tools/call';
  });
};

/** The code a turn's one failed call recorded. */
const failedCallCode = async (generationId: string) => {
  const transcript = await admin().get(
    `/api/v1/generations/${generationId}/transcript`
  );
  expect(transcript.status).toBe(200);
  return transcript.body.steps[0].tool_results[0].error?.code;
};

const agentIds = (body: { data?: Array<{ id: string }> }) => {
  return (body.data ?? []).map((agent) => {
    return agent.id;
  });
};

beforeAll(async () => {
  process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
    .generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  turn = await startAgentToolTurn({ prefix: 'builtinpin' });
  registerBuiltinActionCatalog({
    allow: new Set(['list-agents']),
    added: {
      url: `${turn.target.baseUrl}${NOTE_PATH}`,
      tools: new Map([
        [
          'read-note',
          [{ action: 'secrets:ListSecrets', resourceType: 'secret' }],
        ],
        [
          'send-note',
          [{ action: 'secrets:ListSecrets', resourceType: 'secret' }],
        ],
      ]),
    },
  });
  otherProjectId = (
    await admin().post('/api/v1/projects').send({ name: 'Pin Other' })
  ).body.id;
  granteeProjectId = (
    await admin().post('/api/v1/projects').send({ name: 'Pin Grantee' })
  ).body.id;
  granteeKey = (
    await admin()
      .post('/api/v1/api-keys')
      .send({ name: 'Pin grantee key', project_id: granteeProjectId })
  ).body.key;
  const otherProvider = await admin().post('/api/v1/ai-providers').send({
    project_id: otherProjectId,
    name: 'Pin other provider',
    provider: 'ollama',
    default_model: 'stub-model',
    base_url: 'http://127.0.0.1:9',
  });
  agentInOther = (
    await admin().post('/api/v1/agents').send({
      project_id: otherProjectId,
      name: 'In other project',
      ai_provider_id: otherProvider.body.id,
    })
  ).body.id;
  agentInProject = await turn.createAgent({});
  noCallToken = await createScopedPrincipal({
    adminToken: turn.adminToken,
    projectId: turn.projectId,
    username: 'pinnocall',
    actions: ['tools:GetTool'],
  });
});

beforeEach(() => {
  turn.target.reset();
  turn.target.reply(NOTE_PATH, (body) => {
    const result =
      body.method === 'tools/list'
        ? {
            tools: [
              { name: 'read-note', inputSchema: READ_NOTE_SCHEMA },
              { name: 'send-note', inputSchema: SEND_NOTE_SCHEMA },
            ],
          }
        : { content: [{ type: 'text', text: '{"read":true}' }] };
    return { body: { jsonrpc: '2.0', id: body.id, result } };
  });
});

afterAll(async () => {
  resetBuiltinActionCatalog();
  if (savedKey === undefined) delete process.env.TOOL_ASSERTION_PRIVATE_KEY;
  else process.env.TOOL_ASSERTION_PRIVATE_KEY = savedKey;
  await turn.close();
});

describe('POST /api/v1/tools/{tool_id}/call — builtin project', () => {
  test("a native action omitting project_id runs in the tool's project", async () => {
    const tool = await createTool({ actions: ['list-agents'] });

    const res = await callTool({
      toolId: tool.id,
      action: 'list-agents',
      input: {},
    });

    expect(res.status).toBe(200);
    expect(agentIds(res.body)).toContain(agentInProject);
    expect(agentIds(res.body)).not.toContain(agentInOther);
  });

  test("an argument naming the tool's own project runs", async () => {
    const tool = await createTool({ actions: ['list-agents'] });

    const res = await callTool({
      toolId: tool.id,
      action: 'list-agents',
      input: { project_id: turn.projectId },
    });

    expect(res.status).toBe(200);
    expect(agentIds(res.body)).toContain(agentInProject);
  });

  test('an argument naming another project is refused', async () => {
    const tool = await createTool({ actions: ['list-agents'] });

    const res = await callTool({
      toolId: tool.id,
      action: 'list-agents',
      input: { project_id: otherProjectId },
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BUILTIN_PROJECT_MISMATCH');
    expect(res.body.error.meta).toEqual({
      field: 'project_id',
      source: 'argument',
      tool_project_id: turn.projectId,
    });
  });

  test('a preset naming another project is refused', async () => {
    const tool = await createTool({
      actions: ['list-agents'],
      preset_parameters: { project_id: otherProjectId },
    });

    const res = await callTool({
      toolId: tool.id,
      action: 'list-agents',
      input: {},
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BUILTIN_PROJECT_MISMATCH');
    expect(res.body.error.meta.source).toBe('preset');
  });

  test("an added action declaring project_id gets the tool's project", async () => {
    const tool = await createTool({ actions: ['read-note'] });

    const res = await callTool({
      toolId: tool.id,
      action: 'read-note',
      input: { note_id: 'note_1' },
    });

    expect(res.status).toBe(200);
    expect(noteCalls().at(-1)?.body.params).toEqual({
      name: 'read-note',
      arguments: { note_id: 'note_1', project_id: turn.projectId },
    });
  });

  test('an added action declaring no project_id is sent none', async () => {
    const tool = await createTool({ actions: ['send-note'] });

    const res = await callTool({
      toolId: tool.id,
      action: 'send-note',
      input: { text: 'hi' },
    });

    expect(res.status).toBe(200);
    expect(noteCalls().at(-1)?.body.params).toEqual({
      name: 'send-note',
      arguments: { text: 'hi' },
    });
  });

  test('an added action given another project is refused before its server', async () => {
    const tool = await createTool({ actions: ['read-note'] });

    const res = await callTool({
      toolId: tool.id,
      action: 'read-note',
      input: { note_id: 'note_1', project_id: otherProjectId },
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BUILTIN_PROJECT_MISMATCH');
    expect(noteCalls()).toEqual([]);
  });

  test('401 without a credential', async () => {
    const tool = await createTool({ actions: ['list-agents'] });

    const res = await testClient
      .post(`/api/v1/tools/${tool.id}/call`)
      .send({ action: 'list-agents', input: {} });

    expect(res.status).toBe(401);
  });

  test('403 for a caller without tools:CallTool', async () => {
    const tool = await createTool({ actions: ['list-agents'] });

    const res = await authenticatedTestClient(noCallToken)
      .post(`/api/v1/tools/${tool.id}/call`)
      .send({ action: 'list-agents', input: {} });

    expect(res.status).toBe(403);
  });
});

describe('POST /api/v1/agents/{agent_id}/generate — builtin project', () => {
  test('no builtin action, native or added, offers project_id to the model', async () => {
    const tool = await createTool({ actions: ['list-agents', 'read-note'] });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });

    await turn.generate({ agentId, calls: [] });

    for (const action of ['list-agents', 'read-note']) {
      const properties = offeredProperties({
        model: turn.model,
        toolName: `${tool.name}_${action}`,
      });
      expect(properties).toBeDefined();
      expect(properties).not.toHaveProperty('project_id');
    }
  });

  test("a native action runs in the tool's project", async () => {
    const tool = await createTool({ actions: ['list-agents'] });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });

    const { results } = await turn.generate({
      agentId,
      calls: [{ name: `${tool.name}_list-agents`, args: {} }],
    });

    expect(agentIds(results[0] as { data?: Array<{ id: string }> })).toContain(
      agentInProject
    );
  });

  test('a native action given another project is refused', async () => {
    const tool = await createTool({ actions: ['list-agents'] });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });

    const { id } = await turn.generate({
      agentId,
      calls: [
        {
          name: `${tool.name}_list-agents`,
          args: { project_id: otherProjectId },
        },
      ],
    });

    expect(await failedCallCode(id)).toBe('BUILTIN_PROJECT_MISMATCH');
  });

  test("an added action is sent the tool's project", async () => {
    const tool = await createTool({ actions: ['read-note'] });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });

    await turn.generate({
      agentId,
      calls: [{ name: `${tool.name}_read-note`, args: { note_id: 'n1' } }],
    });

    expect(noteCalls().at(-1)?.body.params).toEqual({
      name: 'read-note',
      arguments: { note_id: 'n1', project_id: turn.projectId },
    });
  });

  test('an added action given another project is refused before its server', async () => {
    const tool = await createTool({ actions: ['read-note'] });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });

    const { id } = await turn.generate({
      agentId,
      calls: [
        {
          name: `${tool.name}_read-note`,
          args: { note_id: 'n1', project_id: otherProjectId },
        },
      ],
    });

    expect(await failedCallCode(id)).toBe('BUILTIN_PROJECT_MISMATCH');
    expect(noteCalls()).toEqual([]);
  });

  test('an added action whose preset names another project is refused', async () => {
    const tool = await createTool({
      actions: ['read-note'],
      preset_parameters_by_action: {
        'read-note': { project_id: otherProjectId },
      },
    });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });

    const { id } = await turn.generate({
      agentId,
      calls: [{ name: `${tool.name}_read-note`, args: { note_id: 'n1' } }],
    });

    expect(await failedCallCode(id)).toBe('BUILTIN_PROJECT_MISMATCH');
    expect(noteCalls()).toEqual([]);
  });

  test("a shared agent's builtin call in a grantee's project reaches the tool's project", async () => {
    const tool = await createTool({ actions: ['read-note'] });
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });
    const share = await admin()
      .post('/api/v1/shares')
      .send({
        project_id: turn.projectId,
        resource: `srn:project/${turn.projectId}/agent/${agentId}`,
        grantee: granteeProjectId,
      });
    expect(share.status).toBe(201);
    const accepted = await authenticatedTestClient(granteeKey).post(
      `/api/v1/shares/${share.body.id}/accept`
    );
    expect(accepted.status).toBe(200);

    const res = await authenticatedTestClient(granteeKey)
      .post(`/api/v1/agents/${agentId}/generate?wait=true`)
      .send({
        messages: [
          proposeCalls([
            { name: `${tool.name}_read-note`, args: { note_id: 'n1' } },
          ]),
        ],
      });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('completed');
    expect(noteCalls().at(-1)?.body.params).toEqual({
      name: 'read-note',
      arguments: { note_id: 'n1', project_id: turn.projectId },
    });
  });
});
