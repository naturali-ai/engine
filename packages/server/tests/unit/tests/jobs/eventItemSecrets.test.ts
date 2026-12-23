import { db } from 'src/db';
import { eventQueueOf } from 'src/lib/eventOutbox';
import { settledGenerationsQueue } from 'src/lib/generationEvents';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { parkNode } from '../../fixtures/decisionPark';
import { pollUntil } from '../../fixtures/poll';
import { proposeCalls } from '../../fixtures/scriptedModel';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { authenticatedTestClient } from '../../testClient';

/**
 * An event is stored in plain text, so nothing a caller authorizes with may be
 * in one: neither the authority its work runs under, whose `tool_context` is
 * the IAM token's layer, nor a credential a record's row holds.
 */

const LAYER = secretSentinel({ label: 'layer' });
const BAG = secretSentinel({ label: 'bag' });
const CREDENTIAL = secretSentinel({ label: 'credential' });

const EVENT_QUEUES: string[] = [
  ...(['webhooks', 'triggers', 'exceptions', 'memory_rules'] as const).map(
    (subscriber) => {
      return eventQueueOf(subscriber).name;
    }
  ),
  settledGenerationsQueue.name,
];

describe('What an event item holds', () => {
  let turn: AgentToolTurn;
  let layered: ReturnType<typeof authenticatedTestClient>;
  /** Every item written for an event, the ones since discarded included. */
  const stored: Array<{ queue: string; payload: Record<string, unknown> }> = [];
  const record = (rows: Array<InstanceType<(typeof db)['QueueItem']>>) => {
    for (const { queue, payload } of rows) {
      if (EVENT_QUEUES.includes(queue)) stored.push({ queue, payload });
    }
  };

  const itemsOfType = (type: string) => {
    return stored.filter(({ payload }) => {
      return payload.type === type;
    });
  };

  const expectStoredWithout = (args: {
    types: string[];
    secrets: string[];
  }) => {
    for (const type of args.types) {
      const items = itemsOfType(type);
      expect({ type, stored: items.length > 0 }).toEqual({
        type,
        stored: true,
      });
      for (const secret of args.secrets) {
        expect(JSON.stringify(items)).not.toContain(secret);
      }
    }
  };

  beforeAll(async () => {
    process.env.EVENT_WORKER_DISABLED = 'true';
    db.QueueItem.addHook('afterBulkCreate', 'eventItemSecrets', record);
    turn = await startAgentToolTurn({ prefix: 'evtsecret' });
    const everything = { statement: [{ effect: 'Allow', action: ['*'] }] };
    const key = await turn
      .api()
      .post('/api/v1/api-keys')
      .send({
        name: turn.unique('key'),
        project_id: turn.projectId,
        policy_ids: [await turn.createPolicy(everything)],
      });
    expect(key.status).toBe(201);
    const token = await authenticatedTestClient(key.body.key)
      .post('/api/v1/iam/tokens')
      .send({ policy: everything, tool_context: { tenant: LAYER } });
    expect(token.status).toBe(201);
    layered = authenticatedTestClient(token.body.token);
  });

  afterAll(async () => {
    delete process.env.EVENT_WORKER_DISABLED;
    db.QueueItem.removeHook('afterBulkCreate', 'eventItemSecrets');
    await turn.close();
  });

  test("a turn's events hold neither its authority nor its tool_context", async () => {
    const tool = await turn.createTool();
    const agentId = await turn.createAgent({
      tool_bindings: [{ tool_id: tool.id }],
    });
    const session = await layered
      .post('/api/v1/sessions')
      .send({ agent_id: agentId, tool_context: { note: BAG } });
    expect(session.status).toBe(201);
    const generation = await layered
      .post(`/api/v1/agents/${agentId}/generate?wait=true`)
      .send({
        messages: [proposeCalls([{ name: tool.name, args: { amount: 1 } }])],
        tool_context: { note: BAG },
      });
    expect(generation.status).toBe(200);

    const row = await db.Generation.findOne({
      where: { publicId: generation.body.id },
      rejectOnEmpty: true,
    });
    expect(JSON.stringify(row.authority)).toContain(LAYER);
    expect(
      stored.some(({ queue }) => {
        return queue === settledGenerationsQueue.name;
      })
    ).toBe(true);
    expectStoredWithout({
      types: ['sessions.created', 'generations.completed'],
      secrets: [LAYER, BAG],
    });
  });

  test("a run's events hold neither its authority nor its tool_context", async () => {
    const orchestration = await turn
      .api()
      .post('/api/v1/orchestrations')
      .send({
        project_id: turn.projectId,
        name: turn.unique('run'),
        nodes: [parkNode({ id: 'ask' })],
        edges: [],
      });
    expect(orchestration.status).toBe(201);
    const run = await layered.post('/api/v1/orchestration-runs').send({
      orchestration_id: orchestration.body.id,
      tool_context: { note: BAG },
    });
    expect(run.status).toBe(201);
    await pollUntil({
      read: () => {
        return Promise.resolve(
          itemsOfType('orchestration_runs.awaiting_input')
        );
      },
      done: (items) => {
        return items.length > 0;
      },
    });

    const row = await db.OrchestrationRun.findOne({
      where: { publicId: run.body.id },
      rejectOnEmpty: true,
    });
    expect(JSON.stringify(row.authority)).toContain(LAYER);
    expect(JSON.stringify(row.toolContext)).toContain(BAG);
    expectStoredWithout({
      types: [
        'orchestration_runs.started',
        'orchestration_runs.awaiting_input',
      ],
      secrets: [LAYER, BAG],
    });
  });

  test("a task's events hold neither its authority nor its tool_context", async () => {
    const workflow = await turn
      .api()
      .post('/api/v1/workflows')
      .send({
        project_id: turn.projectId,
        name: turn.unique('flow'),
        states: [
          { name: 'open', initial: true },
          { name: 'done', terminal: true },
        ],
        transitions: [{ name: 'finish', from: ['open'], to: 'done' }],
      });
    expect(workflow.status).toBe(201);
    const task = await layered.post('/api/v1/tasks').send({
      workflow_id: workflow.body.id,
      title: 'secret-free',
      tool_context: { note: BAG },
    });
    expect(task.status).toBe(201);

    const row = await db.Task.findOne({
      where: { publicId: task.body.id },
      rejectOnEmpty: true,
    });
    expect(JSON.stringify(row.authority)).toContain(LAYER);
    expect(JSON.stringify(row.toolContext)).toContain(BAG);
    expectStoredWithout({ types: ['tasks.created'], secrets: [LAYER, BAG] });
  });

  test("an agent's events mask a credential its row holds", async () => {
    const agentId = await turn.createAgent({});
    await db.Agent.update(
      {
        toolBindings: [
          {
            tool: {
              name: 'inline',
              type: 'http',
              execute: {
                url: 'https://example.test/inline',
                method: 'POST',
                headers: { Authorization: `Bearer ${CREDENTIAL}` },
              },
            },
          },
        ],
      },
      { where: { publicId: agentId } }
    );
    const renamed = await turn
      .api()
      .patch(`/api/v1/agents/${agentId}`)
      .send({ name: turn.unique('renamed') });
    expect(renamed.status).toBe(200);
    const deleted = await turn.api().delete(`/api/v1/agents/${agentId}`);
    expect(deleted.status).toBe(204);

    expect(JSON.stringify(itemsOfType('agents.updated'))).toContain('inline');
    expectStoredWithout({
      types: ['agents.updated', 'agents.deleted'],
      secrets: [CREDENTIAL],
    });
  });
});
