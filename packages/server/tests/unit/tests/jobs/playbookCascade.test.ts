import { db } from 'src/db';
import {
  playbookExecutionQueue,
  playbookExportQueue,
} from 'src/lib/playbookQueues';
import {
  queueUnqueuedPlaybookExecutions,
  recoverPlaybookExports,
} from 'src/lib/playbookUnqueuedWork';
import { drainPlaybookQueues } from 'src/lib/playbookWorker';
import { claimItems, enqueue } from 'src/lib/queue';

import { setupProjectWithUsers, testGrant } from '../../fixtures/bootstrap';
import {
  type ChatCompletionsStub,
  type RecordedRequest,
  startChatCompletionsStub,
} from '../../fixtures/chatCompletionsStub';
import { parkNode } from '../../fixtures/decisionPark';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/**
 * The playbook queues, their worker driven by hand: the in-process worker is
 * off, so every execution and export runs at a drain the test makes, and a
 * drain at a later clock is another worker finding the first one dead. What
 * only a previous release writes — work with no item — is written directly.
 */

/** Past any lease and any parked execution's next read. */
const LATER_MS = 10 * 60 * 1000;

const later = (leases = 1) => {
  return new Date(Date.now() + leases * LATER_MS);
};

/** Claims and abandons the queue's due items at each lease, as workers that keep stopping. */
const interruptEveryAttempt = async (queue: typeof playbookExportQueue) => {
  for (let claim = 0; claim <= 5; claim += 1) {
    expect(
      await claimItems({ queue, limit: 10, now: later(claim) })
    ).toHaveLength(1);
  }
};

const PDF = Buffer.from('%PDF-1.4 proposal');

const gate = () => {
  let open = (): void => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

const amountInput = {
  name: 'amount',
  schema: { type: 'number' },
  required: true,
  source: 'manual',
};

let stub: ChatCompletionsStub;
let adminToken: string;
let projectId: string;
let humanOrchestrationId: string;
let constantToolId: string;
let gatedToolId: string;
let barrierToolId: string;
let pdfToolId: string;
let gatedPdfToolId: string;
let held = gate();
let seq = 0;

const callsTo = (path: string) => {
  return stub.routeRequests.filter((request: RecordedRequest) => {
    return request.url.startsWith(path);
  });
};

const asAdmin = () => {
  return authenticatedTestClient(adminToken);
};

const collect = (args: { tool?: string; transformation?: string } = {}) => {
  return {
    nodes: [
      {
        id: 'revenue',
        title: 'Revenue',
        kind: args.tool ? 'execute' : 'collect',
        final: true,
        inputs: [amountInput],
        ...(args.tool && { executor: { type: 'tool', id: args.tool } }),
        ...(args.transformation && {
          transformations: [
            { name: 'proposal', format: 'pdf', tool: args.transformation },
          ],
        }),
      },
    ],
  };
};

const newCase = async (definition: object): Promise<string> => {
  seq += 1;
  const playbook = await asAdmin()
    .post('/api/v1/playbooks')
    .send({
      policy_ids: await testGrant({ token: adminToken }),
      project_id: projectId,
      name: `jobs-${seq}`,
      definition,
    });
  expect(playbook.status).toBe(201);
  const created = await createPlaybookCase({
    client: asAdmin(),
    playbookId: playbook.body.id,
    body: { subject: `jobs-${seq}` },
  });
  return created.body.id as string;
};

const writeAmounts = async (caseId: string, nodes: string[]) => {
  const res = await asAdmin()
    .post(`/api/v1/playbook-cases/${caseId}/inputs`)
    .send({
      inputs: nodes.map((node) => {
        return {
          node_id: node,
          name: 'amount',
          value: 3,
          expected_revision: null,
        };
      }),
    });
  expect(res.status).toBe(200);
};

const writeAmount = (caseId: string) => {
  return writeAmounts(caseId, ['revenue']);
};

const executionsOf = async (caseId: string) => {
  const res = await asAdmin().get(
    `/api/v1/playbook-cases/${caseId}/executions`
  );
  return res.body.data as Array<Record<string, unknown> & { id: string }>;
};

const exportOf = async (caseId: string, exportId: string) => {
  const res = await asAdmin().get(
    `/api/v1/playbook-cases/${caseId}/exports/${exportId}`
  );
  return res.body;
};

const exportNode = async (caseId: string): Promise<string> => {
  const res = await asAdmin()
    .post(`/api/v1/playbook-cases/${caseId}/nodes/revenue/exports`)
    .send({});
  expect(res.status).toBe(201);
  expect(res.body.data[0].status).toBe('running');
  return res.body.data[0].id as string;
};

const caseDbId = async (caseId: string): Promise<string> => {
  const row = await db.PlaybookCase.findOne({ where: { publicId: caseId } });
  return String(row!.id);
};

/** The case's items, as the previous release, which writes none, leaves it. */
const dropItemsOf = async (caseId: string) => {
  await db.QueueItem.destroy({
    where: {
      queue: playbookExecutionQueue.name,
      groupKey: await caseDbId(caseId),
    },
  });
};

beforeAll(async () => {
  process.env.PLAYBOOK_WORKER_DISABLED = 'true';
  const arrivals: Array<() => void> = [];
  stub = await startChatCompletionsStub({
    routes: {
      '/constant': () => {
        return { body: { ok: true } };
      },
      '/gated-pdf': async () => {
        await held.opened;
        return { body: PDF, contentType: 'application/pdf' };
      },
      '/gated': async () => {
        await held.opened;
        return { body: { late: true } };
      },
      '/barrier': async () => {
        await new Promise<void>((resolve) => {
          arrivals.push(resolve);
          if (arrivals.length % 2 === 0) {
            for (const release of arrivals.splice(0)) release();
          }
        });
        return { body: { together: true } };
      },
      '/pdf': () => {
        return { body: PDF, contentType: 'application/pdf' };
      },
    },
  });
  const setup = await setupProjectWithUsers({
    prefix: 'playbookjobs',
    policyActions: [],
  });
  adminToken = setup.adminToken;
  projectId = setup.projectId;

  const created = async (path: string, body: Record<string, unknown>) => {
    const res = await asAdmin()
      .post(path)
      .send({ project_id: projectId, ...body });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };
  const httpTool = (path: string, responseMode?: string) => {
    return created('/api/v1/tools', {
      name: `jobs${path.replace('/', '-')}`,
      type: 'http',
      description: 'A tool the stub answers',
      parameters: { type: 'object', properties: {} },
      execute: {
        url: `${stub.baseUrl}${path}`,
        method: 'POST',
        ...(responseMode && { response_mode: responseMode }),
      },
    });
  };
  constantToolId = await httpTool('/constant');
  gatedToolId = await httpTool('/gated');
  barrierToolId = await httpTool('/barrier');
  pdfToolId = await httpTool('/pdf', 'base64');
  gatedPdfToolId = await httpTool('/gated-pdf', 'base64');
  humanOrchestrationId = await created('/api/v1/orchestrations', {
    name: 'jobs-human',
    nodes: [parkNode({ id: 'ask', instructions: 'Approve?' })],
    edges: [],
  });
});

beforeEach(() => {
  held = gate();
});

afterEach(() => {
  held.open();
});

afterAll(async () => {
  delete process.env.PLAYBOOK_WORKER_DISABLED;
  await stub.close();
});

describe('playbook execution queue', () => {
  test('runs what the cascade queued', async () => {
    const caseId = await newCase(collect());
    await writeAmount(caseId);
    expect((await executionsOf(caseId))[0].status).toBe('queued');

    expect(await drainPlaybookQueues()).toBe(1);

    expect((await executionsOf(caseId))[0]).toMatchObject({
      status: 'completed',
      output: { amount: 3 },
    });
  });

  test('settles superseded, without running it, an execution whose inputs moved while queued', async () => {
    const caseId = await newCase(collect({ tool: constantToolId }));
    await writeAmount(caseId);
    const current = await asAdmin().get(`/api/v1/playbook-cases/${caseId}`);
    const moved = await asAdmin()
      .post(`/api/v1/playbook-cases/${caseId}/inputs`)
      .send({
        inputs: [
          {
            node_id: 'revenue',
            name: 'amount',
            value: 4,
            expected_revision: current.body.nodes[0].inputs[0].revision,
          },
        ],
      });
    expect(moved.status).toBe(200);
    const calls = callsTo('/constant').length;

    await drainPlaybookQueues();

    const [rerun, queued] = await executionsOf(caseId);
    expect(queued).toMatchObject({
      status: 'completed',
      result: 'superseded',
      output: null,
      output_revision: null,
    });
    expect(rerun).toMatchObject({ status: 'completed', result: 'current' });
    expect(callsTo('/constant').length).toBe(calls + 1);
  });

  test('leaves a paused case queued until it is resumed', async () => {
    const caseId = await newCase(collect());
    await writeAmount(caseId);
    await asAdmin().post(`/api/v1/playbook-cases/${caseId}/pause`);

    expect(await drainPlaybookQueues()).toBe(0);
    expect((await executionsOf(caseId))[0].status).toBe('queued');

    await asAdmin().post(`/api/v1/playbook-cases/${caseId}/resume`);
    await drainPlaybookQueues();
    expect((await executionsOf(caseId))[0].status).toBe('completed');
  });

  test('runs independent nodes of one case at once', async () => {
    const node = (id: string) => {
      return {
        id,
        title: id,
        kind: 'execute',
        inputs: [amountInput],
        executor: { type: 'tool', id: barrierToolId },
      };
    };
    const caseId = await newCase({ nodes: [node('left'), node('right')] });
    await writeAmounts(caseId, ['left', 'right']);
    const before = callsTo('/barrier').length;

    // Each call answers only once the other has arrived.
    const draining = drainPlaybookQueues();
    await pollUntil({
      read: () => {
        return callsTo('/barrier').length - before;
      },
      done: (arrived) => {
        return arrived === 2;
      },
    });
    await draining;

    const executions = await executionsOf(caseId);
    expect(executions).toHaveLength(2);
    for (const execution of executions) {
      expect(execution).toMatchObject({
        status: 'completed',
        output: { together: true },
      });
    }
  });

  test('runs again an execution whose worker stopped before its executor started', async () => {
    const caseId = await newCase(collect({ tool: constantToolId }));
    await writeAmount(caseId);
    const calls = callsTo('/constant').length;
    // A worker claimed it and stopped before running it.
    const abandoned = await claimItems({
      queue: playbookExecutionQueue,
      limit: 10,
    });
    expect(abandoned).toHaveLength(1);
    expect(await drainPlaybookQueues()).toBe(0);

    expect(await drainPlaybookQueues({ now: later() })).toBe(1);

    expect((await executionsOf(caseId))[0]).toMatchObject({
      status: 'completed',
      output: { ok: true },
    });
    expect(callsTo('/constant').length).toBe(calls + 1);
  });

  test('fails as interrupted, without running it again, an execution whose worker stopped after its executor started', async () => {
    const caseId = await newCase(collect({ tool: gatedToolId }));
    await writeAmount(caseId);
    const calls = callsTo('/gated').length;
    const dying = drainPlaybookQueues();
    await pollUntil({
      read: () => {
        return callsTo('/gated').length - calls;
      },
      done: (started) => {
        return started === 1;
      },
    });

    expect(await drainPlaybookQueues({ now: later() })).toBe(1);
    held.open();
    await dying;

    expect((await executionsOf(caseId))[0]).toMatchObject({
      status: 'failed',
      error: { code: 'PLAYBOOK_EXECUTION_INTERRUPTED' },
    });
    expect(callsTo('/gated').length).toBe(calls + 1);
  });

  test('settles an execution parked on a run that ended without an event', async () => {
    const caseId = await newCase({
      nodes: [
        {
          id: 'revenue',
          title: 'Revenue',
          kind: 'execute',
          inputs: [amountInput],
          executor: { type: 'orchestration', id: humanOrchestrationId },
        },
      ],
    });
    await writeAmount(caseId);
    await drainPlaybookQueues();
    const [parked] = await executionsOf(caseId);
    expect(parked.status).toBe('running');
    const cancelled = await asAdmin().post(
      `/api/v1/orchestration-runs/${parked.run_id}/cancel`
    );
    expect(cancelled.status).toBe(200);
    expect(await drainPlaybookQueues()).toBe(0);

    expect(await drainPlaybookQueues({ now: later() })).toBe(1);

    expect((await executionsOf(caseId))[0]).toMatchObject({
      status: 'failed',
      error: { code: 'PLAYBOOK_EXECUTION_FAILED' },
    });
  });
});

describe('playbook execution queue: items that end', () => {
  test('fails an execution whose worker stopped at every attempt, its executor never started', async () => {
    const caseId = await newCase(collect({ tool: constantToolId }));
    await writeAmount(caseId);
    const calls = callsTo('/constant').length;
    await interruptEveryAttempt(playbookExecutionQueue);

    expect(await drainPlaybookQueues({ now: later(6) })).toBe(1);

    expect((await executionsOf(caseId))[0]).toMatchObject({
      status: 'failed',
      error: { code: 'INTERRUPTED' },
    });
    expect(callsTo('/constant').length).toBe(calls);
  });

  test('completes, running nothing, the item of a case deleted while it waited', async () => {
    const caseId = await newCase(collect({ tool: constantToolId }));
    await writeAmount(caseId);
    const group = await caseDbId(caseId);
    const calls = callsTo('/constant').length;
    expect(
      (await asAdmin().delete(`/api/v1/playbook-cases/${caseId}`)).status
    ).toBe(204);

    expect(await drainPlaybookQueues()).toBe(1);

    expect(
      await db.QueueItem.count({
        where: { queue: playbookExecutionQueue.name, groupKey: group },
      })
    ).toBe(0);
    expect(callsTo('/constant').length).toBe(calls);
  });

  test('fails an item that names no execution once its attempts are spent', async () => {
    await enqueue({ queue: playbookExecutionQueue, payload: {} });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(await drainPlaybookQueues({ now: later(attempt) })).toBe(1);
    }
    expect(await drainPlaybookQueues({ now: later(6) })).toBe(0);

    const [failed] = await db.QueueItem.findAll({
      where: { queue: playbookExecutionQueue.name, groupKey: null },
    });
    expect(failed.failedAt).not.toBeNull();
    await failed.destroy();
  });
});

describe('playbook export queue', () => {
  test('renders again an export whose worker stopped before its tool was called', async () => {
    const caseId = await newCase(collect({ transformation: pdfToolId }));
    await writeAmount(caseId);
    await drainPlaybookQueues();
    const exportId = await exportNode(caseId);
    const calls = callsTo('/pdf').length;
    // A worker claimed it and stopped before rendering it.
    const abandoned = await claimItems({
      queue: playbookExportQueue,
      limit: 10,
    });
    expect(abandoned).toHaveLength(1);
    expect(await drainPlaybookQueues()).toBe(0);

    expect(await drainPlaybookQueues({ now: later() })).toBe(1);

    expect(await exportOf(caseId, exportId)).toMatchObject({
      status: 'completed',
      file_id: expect.stringMatching(/^file_/),
    });
    expect(callsTo('/pdf').length).toBe(calls + 1);
  });

  test('fails as interrupted, without calling its tool again, an export whose worker stopped while rendering', async () => {
    const caseId = await newCase(collect({ transformation: gatedPdfToolId }));
    await writeAmount(caseId);
    await drainPlaybookQueues();
    const exportId = await exportNode(caseId);
    const calls = callsTo('/gated-pdf').length;
    const dying = drainPlaybookQueues();
    await pollUntil({
      read: () => {
        return callsTo('/gated-pdf').length - calls;
      },
      done: (started) => {
        return started === 1;
      },
    });

    expect(await drainPlaybookQueues({ now: later() })).toBe(1);
    held.open();
    await dying;

    expect(await exportOf(caseId, exportId)).toMatchObject({
      status: 'failed',
      file_id: null,
      error: { code: 'PLAYBOOK_EXPORT_INTERRUPTED' },
      finished_at: expect.any(String),
    });
    expect(callsTo('/gated-pdf').length).toBe(calls + 1);
  });
});

describe('playbook export queue: items that end', () => {
  test('fails an export whose worker stopped at every attempt, its tool never called', async () => {
    const caseId = await newCase(collect({ transformation: pdfToolId }));
    await writeAmount(caseId);
    await drainPlaybookQueues();
    const exportId = await exportNode(caseId);
    const calls = callsTo('/pdf').length;
    await interruptEveryAttempt(playbookExportQueue);

    expect(await drainPlaybookQueues({ now: later(6) })).toBe(1);

    expect(await exportOf(caseId, exportId)).toMatchObject({
      status: 'failed',
      error: { code: 'INTERRUPTED' },
    });
    expect(callsTo('/pdf').length).toBe(calls);
  });

  test('completes, calling nothing, the item of an export whose case was deleted', async () => {
    const caseId = await newCase(collect({ transformation: pdfToolId }));
    await writeAmount(caseId);
    await drainPlaybookQueues();
    await exportNode(caseId);
    const calls = callsTo('/pdf').length;
    expect(
      (await asAdmin().delete(`/api/v1/playbook-cases/${caseId}`)).status
    ).toBe(204);

    expect(await drainPlaybookQueues()).toBe(1);

    expect(callsTo('/pdf').length).toBe(calls);
  });
});

describe('work a previous release left', () => {
  test('queues and runs an execution it queued', async () => {
    const caseId = await newCase(collect());
    await writeAmount(caseId);
    await dropItemsOf(caseId);
    expect(await drainPlaybookQueues()).toBe(0);

    expect(await queueUnqueuedPlaybookExecutions()).toBe(1);
    expect(await queueUnqueuedPlaybookExecutions()).toBe(0);
    expect(await drainPlaybookQueues()).toBe(1);

    expect((await executionsOf(caseId))[0]).toMatchObject({
      status: 'completed',
      output: { amount: 3 },
    });
  });

  test('fails as interrupted an execution it left running past its lease', async () => {
    const caseId = await newCase(collect());
    await writeAmount(caseId);
    await dropItemsOf(caseId);
    const [queued] = await executionsOf(caseId);
    await db.PlaybookExecution.update(
      { status: 'running', leaseExpiresAt: new Date(Date.now() - 1000) },
      { where: { publicId: queued.id } }
    );

    // Two API processes sweep at once; one hands it.
    const handed = await Promise.all([
      queueUnqueuedPlaybookExecutions({ now: new Date() }),
      queueUnqueuedPlaybookExecutions({ now: new Date() }),
    ]);
    expect(handed[0] + handed[1]).toBe(1);
    expect(await drainPlaybookQueues()).toBe(1);

    expect((await executionsOf(caseId))[0]).toMatchObject({
      status: 'failed',
      error: { code: 'PLAYBOOK_EXECUTION_INTERRUPTED' },
    });
  });

  test('leaves to it an execution it claimed, until its lease ends', async () => {
    const caseId = await newCase(collect());
    await writeAmount(caseId);
    const [queued] = await executionsOf(caseId);
    const leaseExpiresAt = new Date(Date.now() + 60 * 60 * 1000);
    await db.PlaybookExecution.update(
      { status: 'running', leaseExpiresAt },
      { where: { publicId: queued.id } }
    );

    expect(await drainPlaybookQueues()).toBe(1);

    expect((await executionsOf(caseId))[0].status).toBe('running');
    const [item] = await db.QueueItem.findAll({
      where: {
        queue: playbookExecutionQueue.name,
        groupKey: await caseDbId(caseId),
      },
    });
    expect(item.availableAt.getTime()).toBe(leaseExpiresAt.getTime());
    expect(item.failures).toBe(0);
  });

  test('fails, as interrupted, an export it left running', async () => {
    const caseId = await newCase(collect());
    await writeAmount(caseId);
    await drainPlaybookQueues();
    const row = await db.PlaybookCase.findOne({ where: { publicId: caseId } });
    const left = await db.PlaybookExport.create({
      caseId: row!.id as number,
      node: 'revenue',
      revision: 2,
      playbookVersion: 1,
      transformation: 'proposal',
      format: 'pdf',
      toolId: 'tool_gone',
      status: 'running',
      leaseExpiresAt: new Date(Date.now() - 1000),
    });

    expect(await recoverPlaybookExports({ now: new Date() })).toBe(1);

    expect(await exportOf(caseId, left.publicId)).toMatchObject({
      status: 'failed',
      error: { code: 'PLAYBOOK_EXPORT_INTERRUPTED' },
      finished_at: expect.any(String),
    });
  });

  test('leaves an export inside its lease running', async () => {
    const caseId = await newCase(collect());
    const row = await db.PlaybookCase.findOne({ where: { publicId: caseId } });
    await db.PlaybookExport.create({
      caseId: row!.id as number,
      node: 'revenue',
      revision: 1,
      playbookVersion: 1,
      transformation: 'proposal',
      format: 'pdf',
      toolId: 'tool_live',
      status: 'running',
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });

    expect(await recoverPlaybookExports()).toBe(0);
  });
});
