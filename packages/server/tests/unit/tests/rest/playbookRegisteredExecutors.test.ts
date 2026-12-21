import { flushPlaybookExecutions } from 'src/lib/playbookCascade';
import { PROTOCOL_ANSWER_MAX_BYTES } from 'src/lib/requestBounds';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import {
  createProjectPolicy,
  createScopedPrincipal,
  testGrant,
} from '../../fixtures/bootstrap';
import {
  DOWN_URL,
  type ExecutorTypeHandler,
  resolvesTo,
  startExecutorTypeHandler,
} from '../../fixtures/executorTypeHandler';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * A deployment registers an executor type whose handler resolves an id to an
 * agent of the project: a node naming it runs that agent for the case's
 * actor, and authoring refuses an id the handler does not resolve.
 */

const TYPE = 'expert';

const RECORDS = {
  nodes: [
    {
      id: 'note',
      title: 'Note',
      kind: 'collect',
      final: true,
      inputs: [
        {
          name: 'text',
          schema: { type: 'string' },
          required: true,
          source: 'manual',
        },
      ],
    },
  ],
};

const definitionOf = (executor: Record<string, unknown>) => {
  return {
    nodes: [
      {
        id: 'ask',
        title: 'Ask',
        kind: 'execute',
        inputs: [
          {
            name: 'prompt',
            schema: { type: 'string' },
            required: true,
            source: 'manual',
          },
        ],
        executor,
      },
    ],
  };
};

const NOT_FOUND_PROBLEM = {
  code: 'EXECUTOR_NOT_FOUND',
  path: 'definition.nodes[0].executor.id',
};

const codesOf = (problems: { code: string; path: string }[]) => {
  return problems.map(({ code, path }) => {
    return { code, path };
  });
};

describe('Playbook executors of a registered type', () => {
  let turn: AgentToolTurn;
  let handler: ExecutorTypeHandler;
  let grant: string[];
  let agentId: string;
  let toolName: string;
  let recordsPlaybookId: string;
  let actorA: string;
  let actorB: string;
  let caseOfA: string;
  let caseOfB: string;

  const playbookBody = (body: Record<string, unknown>) => {
    return {
      project_id: turn.projectId,
      name: turn.unique('registered'),
      policy_ids: grant,
      ...body,
    };
  };

  const createPlaybook = (body: Record<string, unknown>, token?: string) => {
    return authenticatedTestClient(token ?? turn.adminToken)
      .post('/api/v1/playbooks')
      .send(playbookBody(body));
  };

  const validate = (body: Record<string, unknown>, token?: string) => {
    return authenticatedTestClient(token ?? turn.adminToken)
      .post('/api/v1/playbooks/validate')
      .send({ project_id: turn.projectId, ...body });
  };

  const actor = async (name: string) => {
    const res = await turn
      .api()
      .post('/api/v1/actors')
      .send({ project_id: turn.projectId, name: turn.unique(name) });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };

  const newCase = async (args: {
    playbookId: string;
    actorId: string;
    inputs: Array<{ node_id: string; name: string; value: unknown }>;
  }) => {
    const created = await createPlaybookCase({
      client: turn.api(),
      playbookId: args.playbookId,
      body: { subject: turn.unique('case'), actor_id: args.actorId },
    });
    expect(created.status).toBe(201);
    const caseId = created.body.id as string;
    const written = await turn
      .api()
      .post(`/api/v1/playbook-cases/${caseId}/inputs`)
      .send({
        inputs: args.inputs.map((input) => {
          return { ...input, expected_revision: null };
        }),
      });
    expect(written.status).toBe(200);
    await flushPlaybookExecutions();
    return caseId;
  };

  /** Runs the `ask` node of a new case of `actorId`; its execution. */
  const runAsk = async (args: { playbookId: string; actorId: string }) => {
    const caseId = await newCase({
      playbookId: args.playbookId,
      actorId: args.actorId,
      inputs: [
        {
          node_id: 'ask',
          name: 'prompt',
          value: JSON.stringify({
            calls: [
              {
                name: `${toolName}_list-playbook-cases`,
                args: { playbook_id: recordsPlaybookId, limit: 100 },
              },
            ],
          }),
        },
      ],
    });
    const executions = await turn
      .api()
      .get(`/api/v1/playbook-cases/${caseId}/executions?limit=100`);
    expect(executions.status).toBe(200);
    return executions.body.data[0];
  };

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'pbkregistered' });
    handler = await startExecutorTypeHandler();
    grant = await testGrant({ token: turn.adminToken });
    const tool = await turn.createTool({
      type: 'builtin',
      execute: undefined,
      parameters: undefined,
      actions: ['list-playbook-cases'],
      preset_parameters: { actor_id: '{{context:actor_id}}' },
    });
    toolName = tool.name;
    agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });
    const records = await turn
      .api()
      .post('/api/v1/playbooks')
      .send(playbookBody({ definition: RECORDS }));
    expect(records.status).toBe(201);
    recordsPlaybookId = records.body.id;
    actorA = await actor('A');
    actorB = await actor('B');
    const note = [{ node_id: 'note', name: 'text', value: 'kept' }];
    caseOfA = await newCase({
      playbookId: recordsPlaybookId,
      actorId: actorA,
      inputs: note,
    });
    caseOfB = await newCase({
      playbookId: recordsPlaybookId,
      actorId: actorB,
      inputs: note,
    });
  });

  beforeEach(() => {
    handler.asked.length = 0;
    handler.replies.clear();
    handler.replies.set('exp_found', resolvesTo(agentId));
    handler.register({ name: TYPE });
  });

  afterEach(() => {
    handler.unregister();
  });

  afterAll(async () => {
    await handler.close();
    await turn.close();
  });

  describe('POST /api/v1/playbook-cases/{case_id}/inputs', () => {
    let playbookId: string;

    beforeEach(async () => {
      const res = await createPlaybook({
        definition: definitionOf({ type: TYPE, id: 'exp_found' }),
      });
      expect(res.status).toBe(201);
      playbookId = res.body.id;
    });

    test("runs the resolved agent for the case's actor", async () => {
      const execution = await runAsk({ playbookId, actorId: actorA });

      expect(execution.status).toBe('completed');
      expect(execution.executor).toEqual({ type: TYPE, id: 'exp_found' });
      const generation = await turn
        .api()
        .get(`/api/v1/generations/${execution.run_id}`);
      expect(generation.body.agent_id).toBe(agentId);
      expect(generation.body.actor_id).toBe(actorA);
    });

    test("its pinned tool calls reach only the actor's cases", async () => {
      const execution = await runAsk({ playbookId, actorId: actorA });

      const [listed] = JSON.parse(execution.output) as Array<{
        data: Array<{ id: string }>;
      }>;
      const ids = listed.data.map((row) => {
        return row.id;
      });
      expect(ids).toContain(caseOfA);
      expect(ids).not.toContain(caseOfB);
    });

    test('asks the handler with a signed question naming the project', async () => {
      await runAsk({ playbookId, actorId: actorB });

      expect(handler.asked.at(-1)).toEqual({
        body: { type: TYPE, id: 'exp_found', project_id: turn.projectId },
        signed: true,
      });
    });

    test('fails the execution of an id the handler no longer resolves', async () => {
      handler.replies.delete('exp_found');

      const execution = await runAsk({ playbookId, actorId: actorA });

      expect(execution.status).toBe('failed');
      expect(execution.error.code).toBe('PLAYBOOK_EXECUTION_FAILED');
    });

    test('fails the execution when the handler cannot be reached', async () => {
      handler.register({ name: TYPE, url: DOWN_URL });

      const execution = await runAsk({ playbookId, actorId: actorA });

      expect(execution.status).toBe('failed');
      expect(execution.error.code).toBe('EXECUTOR_RESOLVER_UNAVAILABLE');
    });
  });

  describe('POST /api/v1/playbooks', () => {
    test('creates a playbook naming a resolved id', async () => {
      const res = await createPlaybook({
        definition: definitionOf({ type: TYPE, id: 'exp_found' }),
      });
      expect(res.status).toBe(201);
      expect(res.body.id).toBeDefined();
      expect(res.body.definition.nodes[0].executor).toEqual({
        type: TYPE,
        id: 'exp_found',
      });
    });

    test('refuses an id the handler does not resolve', async () => {
      const res = await createPlaybook({
        definition: definitionOf({ type: TYPE, id: 'exp_missing' }),
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('PLAYBOOK_VALIDATION_FAILED');
      expect(codesOf(res.body.error.meta.problems)).toEqual([
        NOT_FOUND_PROBLEM,
      ]);
    });

    test('refuses an id resolving to an agent outside the project', async () => {
      handler.replies.set('exp_stray', resolvesTo('agt_missing'));
      const res = await createPlaybook({
        definition: definitionOf({ type: TYPE, id: 'exp_stray' }),
      });
      expect(res.status).toBe(400);
      expect(codesOf(res.body.error.meta.problems)).toEqual([
        NOT_FOUND_PROBLEM,
      ]);
    });

    test('refuses a type no registration names with 400 VALIDATION_FAILED', async () => {
      const res = await createPlaybook({
        definition: definitionOf({ type: 'robot', id: 'exp_found' }),
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('refuses a registered type once it is unregistered', async () => {
      handler.unregister();
      const res = await createPlaybook({
        definition: definitionOf({ type: TYPE, id: 'exp_found' }),
      });
      handler.register({ name: TYPE });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    });

    test('fails closed with 502 when the handler cannot be reached', async () => {
      handler.register({ name: TYPE, url: DOWN_URL });
      const res = await createPlaybook({
        definition: definitionOf({ type: TYPE, id: 'exp_found' }),
      });
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EXECUTOR_RESOLVER_UNAVAILABLE');
    });

    test('fails closed on an answer outside the protocol', async () => {
      handler.replies.set('exp_found', { status: 200, body: { id: 1 } });
      const res = await createPlaybook({
        definition: definitionOf({ type: TYPE, id: 'exp_found' }),
      });
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EXECUTOR_RESOLVER_UNAVAILABLE');
    });

    test('fails closed on an answer over PROTOCOL_ANSWER_MAX_BYTES', async () => {
      handler.replies.set('exp_found', {
        status: 200,
        body: {
          agent_id: 'agt_padding',
          padding: 'x'.repeat(PROTOCOL_ANSWER_MAX_BYTES),
        },
      });
      const res = await createPlaybook({
        definition: definitionOf({ type: TYPE, id: 'exp_found' }),
      });
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EXECUTOR_RESOLVER_UNAVAILABLE');
      expect(res.body.error.message).toContain('answer too large');
    });

    test('refuses policy_ids that do not grant the resolved agent', async () => {
      const readOnly = await createProjectPolicy({
        adminToken: turn.adminToken,
        projectId: turn.projectId,
        actions: ['playbooks:GetPlaybook'],
      });
      const res = await createPlaybook({
        definition: definitionOf({ type: TYPE, id: 'exp_found' }),
        policy_ids: [readOnly],
      });
      expect(res.status).toBe(400);
      expect(codesOf(res.body.error.meta.problems)).toEqual([
        {
          code: 'EXECUTOR_NOT_GRANTED',
          path: 'definition.nodes[0].executor.id',
        },
      ]);
    });

    test('returns 403 ACTION_NOT_HELD to a writer who may not start the resolved agent', async () => {
      const token = await createScopedPrincipal({
        adminToken: turn.adminToken,
        projectId: turn.projectId,
        username: 'pbkregisterednostart',
        actions: ['playbooks:CreatePlaybook'],
      });
      const held = await createProjectPolicy({
        adminToken: turn.adminToken,
        projectId: turn.projectId,
        actions: ['playbooks:CreatePlaybook'],
      });
      const res = await createPlaybook(
        {
          definition: definitionOf({ type: TYPE, id: 'exp_found' }),
          policy_ids: [held],
        },
        token
      );
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ACTION_NOT_HELD');
      expect(res.body.error.meta).toEqual({
        action: 'agents:CreateAgentGeneration',
        resource: `srn:project/${turn.projectId}/agent/${agentId}`,
      });
    });
  });

  describe('PATCH /api/v1/playbooks/{playbook_id}', () => {
    test('refuses an id the handler does not resolve', async () => {
      const created = await createPlaybook({ definition: RECORDS });
      expect(created.status).toBe(201);

      const res = await turn
        .api()
        .patch(`/api/v1/playbooks/${created.body.id}`)
        .send({ definition: definitionOf({ type: TYPE, id: 'exp_missing' }) });
      expect(res.status).toBe(400);
      expect(codesOf(res.body.error.meta.problems)).toEqual([
        NOT_FOUND_PROBLEM,
      ]);
    });
  });

  describe('POST /api/v1/playbooks/validate', () => {
    test('answers valid for a resolved id', async () => {
      const res = await validate({
        definition: definitionOf({ type: TYPE, id: 'exp_found' }),
        policy_ids: grant,
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ valid: true, problems: [] });
    });

    test('reports an id the handler does not resolve', async () => {
      const res = await validate({
        definition: definitionOf({ type: TYPE, id: 'exp_missing' }),
      });
      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(false);
      expect(codesOf(res.body.problems)).toEqual([NOT_FOUND_PROBLEM]);
    });

    test('fails closed with 502 when the handler cannot be reached', async () => {
      handler.register({ name: TYPE, url: DOWN_URL });
      const res = await validate({
        definition: definitionOf({ type: TYPE, id: 'exp_found' }),
      });
      expect(res.status).toBe(502);
      expect(res.body.error.code).toBe('EXECUTOR_RESOLVER_UNAVAILABLE');
    });

    test('returns 401 without a token', async () => {
      const res = await testClient.post('/api/v1/playbooks/validate').send({
        project_id: turn.projectId,
        definition: definitionOf({ type: TYPE, id: 'exp_found' }),
      });
      expect(res.status).toBe(401);
    });

    test('returns 403 for a caller who may not validate in the project', async () => {
      const token = await createScopedPrincipal({
        adminToken: turn.adminToken,
        projectId: turn.projectId,
        username: 'pbkregisterednovalidate',
        actions: ['playbooks:GetPlaybook'],
      });
      const res = await validate(
        { definition: definitionOf({ type: TYPE, id: 'exp_found' }) },
        token
      );
      expect(res.status).toBe(403);
      expect(handler.asked).toEqual([]);
    });
  });
});
