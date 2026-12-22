import { db } from 'src/db';
import {
  drainEvalQueueOnce,
  reapAbandonedEvalRuns,
} from 'src/lib/evaluationWorker';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { evalTaskRows } from '../../fixtures/queuedTasks';
import { mockCreateGeneration } from '../../setupTestsAfterEnv';
import { authenticatedTestClient } from '../../testClient';

/** A queued run whose items, Eval, dataset or project go before a worker gets there. */

let adminToken: string;
let projectId: string;
let agentId: string;
let policyId: string;
let seq = 0;

const post = async (path: string, body: Record<string, unknown>) => {
  const res = await authenticatedTestClient(adminToken).post(path).send(body);
  expect(res.status).toBe(201);
  return res.body as { id: string };
};

const remove = async (path: string) => {
  const res = await authenticatedTestClient(adminToken).delete(path);
  expect(res.status).toBe(204);
};

const createAgent = async (project: string) => {
  const secret = await post('/api/v1/secrets', {
    project_id: project,
    name: 'key',
    value: 'sk-test',
  });
  const provider = await post('/api/v1/ai-providers', {
    project_id: project,
    name: 'provider',
    provider: 'openai',
    default_model: 'gpt-4o',
    secret_id: secret.id,
  });
  const agent = await post('/api/v1/agents', {
    project_id: project,
    name: 'agent',
    ai_provider_id: provider.id,
  });
  return agent.id;
};

/** A queued run over `items` items; with probes, every item but one is held. */
const startRun = async (args: {
  project?: string;
  agent?: string;
  items: number;
  probed?: boolean;
}) => {
  seq += 1;
  const project = args.project ?? projectId;
  const dataset = await post('/api/v1/datasets', {
    project_id: project,
    name: `deleted-${seq}`,
  });
  const items: string[] = [];
  for (let n = 0; n < args.items; n += 1) {
    const item = await post(`/api/v1/datasets/${dataset.id}/items`, {
      input: [{ role: 'user', content: `question ${n}` }],
    });
    items.push(item.id);
  }
  const evaluation = await post('/api/v1/evals', {
    policy_ids: [policyId],
    project_id: project,
    name: `deleted-${seq}`,
    agent_id: args.agent ?? agentId,
    dataset_id: dataset.id,
    scorers: [{ type: 'contains', name: 'has_yes', value: 'yes' }],
    ...(args.probed && {
      criteria: [
        {
          name: 'says_yes',
          description: 'Says yes',
          scorers: ['has_yes'],
          probes: [
            { output: 'yes', passed: true },
            { output: 'no', passed: false },
          ],
        },
      ],
    }),
  });
  const run = await post(`/api/v1/evals/${evaluation.id}/runs`, {
    wait: false,
  });
  const row = await db.EvalRun.findOne({ where: { publicId: run.id } });
  return {
    datasetId: dataset.id,
    evalId: evaluation.id,
    items,
    row: row!,
    runDbId: row!.id as number,
  };
};

beforeAll(async () => {
  process.env.EVAL_WORKER_DISABLED = 'true';
  const setup = await setupProjectWithUsers({
    prefix: 'evaldeleted',
    policyActions: ['agents:CreateAgentGeneration'],
    createNoPermUser: false,
  });
  adminToken = setup.adminToken;
  projectId = setup.projectId;
  policyId = setup.policyId!;
  agentId = await createAgent(projectId);
  mockCreateGeneration.mockImplementation(async () => {
    seq += 1;
    return {
      id: `gen_deleted_${seq}`,
      traceId: `trc_deleted_${seq}`,
      status: 'completed' as const,
      output: { model: 'm', content: 'yes', finishReason: 'stop' as const },
    };
  });
});

afterAll(() => {
  delete process.env.EVAL_WORKER_DISABLED;
});

test('an item deleted before it ran is skipped, and the run settles on the rest', async () => {
  const run = await startRun({ items: 2 });
  await remove(`/api/v1/datasets/${run.datasetId}/items/${run.items[0]}`);

  expect(await drainEvalQueueOnce()).toBe(2);

  await run.row.reload();
  expect(run.row.status).toBe('completed');
  expect(await db.EvalResult.count({ where: { evalRunId: run.runDbId } })).toBe(
    1
  );
});

test('a run whose every item was deleted is failed as abandoned', async () => {
  const run = await startRun({ items: 1 });
  await remove(`/api/v1/datasets/${run.datasetId}/items/${run.items[0]}`);

  expect(await drainEvalQueueOnce()).toBe(1);
  await run.row.reload();
  expect(run.row.status).toBe('running');

  await reapAbandonedEvalRuns({ now: new Date(Date.now() + 86_400_000) });
  await run.row.reload();
  expect(run.row.status).toBe('failed');
  expect(run.row.error).toMatchObject({ code: 'EVAL_RUN_ABANDONED' });
});

test('a task whose run is gone ends without a generation', async () => {
  const run = await startRun({ items: 1 });
  await run.row.destroy();
  mockCreateGeneration.mockClear();

  expect(await drainEvalQueueOnce()).toBe(1);

  expect(mockCreateGeneration).not.toHaveBeenCalled();
  expect(await evalTaskRows.count({ where: { evalRunId: run.runDbId } })).toBe(
    0
  );
});

describe('held tasks go with what they belong to', () => {
  test.each([
    [
      'the Eval',
      (run: { evalId: string }) => {
        return `/api/v1/evals/${run.evalId}`;
      },
    ],
    [
      'the dataset',
      (run: { datasetId: string }) => {
        return `/api/v1/datasets/${run.datasetId}`;
      },
    ],
  ])('deleting %s', async (_name, path) => {
    const run = await startRun({ items: 2, probed: true });
    expect(
      await evalTaskRows.count({ where: { evalRunId: run.runDbId } })
    ).toBe(2);
    await remove(path(run));
    expect(
      await evalTaskRows.count({ where: { evalRunId: run.runDbId } })
    ).toBe(0);
  });

  test('deleting the project', async () => {
    const project = await post('/api/v1/projects', { name: 'evaldeleted-2' });
    const run = await startRun({
      project: project.id,
      agent: await createAgent(project.id),
      items: 2,
      probed: true,
    });
    await remove(`/api/v1/projects/${project.id}?force=true`);
    expect(
      await evalTaskRows.count({ where: { evalRunId: run.runDbId } })
    ).toBe(0);
  });
});
