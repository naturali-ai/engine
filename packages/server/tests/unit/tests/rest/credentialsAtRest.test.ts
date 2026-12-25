import { db } from 'src/db';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { parkNode } from '../../fixtures/decisionPark';
import { proposeCalls } from '../../fixtures/scriptedModel';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { authenticatedTestClient } from '../../testClient';

/**
 * A row holding a caller's `tool_context`, or an authority carrying an IAM
 * token's layer, stores it encrypted: reading the table does not read it.
 */

const LAYER = secretSentinel({ label: 'layer' });
const BAG = secretSentinel({ label: 'bag' });

/** The row as the database holds it, every column included. */
const storedRow = async (args: {
  table: string;
  publicId: string;
}): Promise<string> => {
  const [rows] = await db.sequelize.query(
    `SELECT row_to_json(t)::text AS row FROM ${args.table} t WHERE public_id = :id`,
    { replacements: { id: args.publicId } }
  );
  expect(rows).toHaveLength(1);
  return JSON.stringify(rows[0]);
};

describe('Credentials a row holds at rest', () => {
  let turn: AgentToolTurn;
  let layered: ReturnType<typeof authenticatedTestClient>;
  let policyId: string;

  beforeAll(async () => {
    turn = await startAgentToolTurn({ prefix: 'atrest' });
    const everything = { statement: [{ effect: 'Allow', action: ['*'] }] };
    policyId = await turn.createPolicy(everything);
    const key = await turn
      .api()
      .post('/api/v1/api-keys')
      .send({
        name: turn.unique('key'),
        project_id: turn.projectId,
        policy_ids: [policyId],
      });
    expect(key.status).toBe(201);
    const token = await authenticatedTestClient(key.body.key)
      .post('/api/v1/iam/tokens')
      .send({ policy: everything, tool_context: { tenant: LAYER } });
    expect(token.status).toBe(201);
    layered = authenticatedTestClient(token.body.token);
  });

  afterAll(async () => {
    await turn.close();
  });

  test('a session and its generation hold neither the bag nor the layer readable', async () => {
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

    const sessionRow = await db.Session.findOne({
      where: { publicId: session.body.id },
      rejectOnEmpty: true,
    });
    expect(sessionRow.toolContext).toEqual({ note: BAG });
    const generationRow = await db.Generation.findOne({
      where: { publicId: generation.body.id },
      rejectOnEmpty: true,
    });
    expect(JSON.stringify(generationRow.authority)).toContain(LAYER);

    for (const [table, publicId] of [
      ['sessions', session.body.id],
      ['generations', generation.body.id],
    ]) {
      const row = await storedRow({ table, publicId });
      expect(row).not.toContain(BAG);
      expect(row).not.toContain(LAYER);
    }
  });

  test('a run holds neither the bag nor the layer readable', async () => {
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

    const row = await db.OrchestrationRun.findOne({
      where: { publicId: run.body.id },
      rejectOnEmpty: true,
    });
    expect(row.toolContext).toEqual({ note: BAG });
    expect(JSON.stringify(row.authority)).toContain(LAYER);
    const stored = await storedRow({
      table: 'orchestration_runs',
      publicId: run.body.id,
    });
    expect(stored).not.toContain(BAG);
    expect(stored).not.toContain(LAYER);
  });

  test('a task holds neither the bag nor the layer readable', async () => {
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
      title: 'sealed',
      tool_context: { note: BAG },
    });
    expect(task.status).toBe(201);

    const row = await db.Task.findOne({
      where: { publicId: task.body.id },
      rejectOnEmpty: true,
    });
    expect(row.toolContext).toEqual({ note: BAG });
    expect(JSON.stringify(row.authority)).toContain(LAYER);
    const stored = await storedRow({ table: 'tasks', publicId: task.body.id });
    expect(stored).not.toContain(BAG);
    expect(stored).not.toContain(LAYER);
  });

  test('a trigger holds its bag only readable through the key', async () => {
    const agentId = await turn.createAgent({});
    const trigger = await layered.post('/api/v1/triggers').send({
      policy_ids: [policyId],
      project_id: turn.projectId,
      name: turn.unique('trigger'),
      type: 'manual',
      target_type: 'agent',
      target_id: agentId,
      tool_context: { note: BAG },
    });
    expect(trigger.status).toBe(201);

    const row = await db.Trigger.findOne({
      where: { publicId: trigger.body.id },
      rejectOnEmpty: true,
    });
    expect(row.toolContext).toEqual({ note: BAG });
    expect(
      await storedRow({ table: 'triggers', publicId: trigger.body.id })
    ).not.toContain(BAG);
  });

  test('a bulk update stores the bag sealed and a clear stores nothing', async () => {
    const agentId = await turn.createAgent({});
    const session = await turn
      .api()
      .post('/api/v1/sessions')
      .send({ agent_id: agentId });
    expect(session.status).toBe(201);
    const where = { publicId: session.body.id };

    await db.Session.update({ toolContext: { note: BAG } }, { where });
    expect(
      await storedRow({ table: 'sessions', publicId: session.body.id })
    ).not.toContain(BAG);
    const sealed = await db.Session.findOne({ where, rejectOnEmpty: true });
    expect(sealed.toolContext).toEqual({ note: BAG });

    await sealed.update({ toolContext: null });
    const cleared = await db.Session.findOne({ where, rejectOnEmpty: true });
    expect(cleared.toolContext).toBeNull();
  });

  test('a value that cannot be decrypted fails without being quoted', async () => {
    const agentId = await turn.createAgent({});
    const session = await turn
      .api()
      .post('/api/v1/sessions')
      .send({ agent_id: agentId });
    expect(session.status).toBe(201);
    await db.sequelize.query(
      'UPDATE sessions SET tool_context_sealed = :value WHERE public_id = :id',
      { replacements: { value: BAG, id: session.body.id } }
    );

    const row = await db.Session.findOne({
      where: { publicId: session.body.id },
      rejectOnEmpty: true,
    });
    let failure: unknown;
    try {
      void row.toolContext;
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(String((failure as Error).message)).not.toContain(BAG);
    expect(String((failure as Error).stack)).not.toContain(BAG);
  });
});
