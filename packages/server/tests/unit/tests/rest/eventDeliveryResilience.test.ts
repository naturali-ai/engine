import { db } from 'src/db';
import { droppedEventCount } from 'src/lib/eventDrops';
import { eventQueueOf, type EventSubscriber } from 'src/lib/eventOutbox';
import * as policiesAllow from 'src/lib/policiesAllow';
import { drainQueue } from 'src/lib/queue';
import { sweepDueWebhookDeliveries } from 'src/lib/webhookDispatcher';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { pollFor, pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/**
 * The event pipeline under a database failure, driven from the request that
 * emits. A failure before the event is stored fails the write with it. One
 * after the answer costs a retry: in process for a blip, and for an outage at
 * the stored event's next attempt, which `recovered` runs by moving the clock.
 *
 * Each `jest.spyOn(db.*)` is the sanctioned force-failure stub for a `.catch()`
 * resilience branch: no real database write fails on demand. A `…Once` stub
 * rejects one call and the retry then runs on the real database; a persistent
 * stub is restored as soon as the drop it causes has been observed.
 */

type Delivery = {
  id: string;
  status: string;
  attempts: number;
  payload: { resource_id?: string; project_id?: string };
};

const MINUTE_MS = 60_000;

/** The stored event about `resourceId`, once its attempt has failed. */
const failedAttempt = (args: {
  subscriber: EventSubscriber;
  resourceId: string;
}) => {
  return pollUntil({
    read: () => {
      return db.QueueItem.findAll({
        where: { queue: eventQueueOf(args.subscriber).name, claimedAt: null },
      });
    },
    done: (items) => {
      return items.some((item) => {
        return item.failures > 0 && item.payload.resourceId === args.resourceId;
      });
    },
  });
};

/**
 * What the queue worker does at the next attempt's time, to the last item. A
 * drain claims nothing while this process's own holds every slot, so the queue
 * is read rather than the drain's count.
 */
const recovered = async (subscriber: EventSubscriber) => {
  const queue = eventQueueOf(subscriber);
  const now = new Date(Date.now() + MINUTE_MS);
  await pollUntil({
    read: async () => {
      await drainQueue({ queue, now });
      return db.QueueItem.count({ where: { queue: queue.name } });
    },
    done: (pending) => {
      return pending === 0;
    },
  });
};

describe('Event delivery resilience', () => {
  let adminToken: string;
  let userToken: string;
  let projectId: string;
  let webhookId: string;
  let seq = 0;

  const asUser = () => {
    return authenticatedTestClient(userToken);
  };

  const createFile = async (): Promise<string> => {
    seq += 1;
    const res = await asUser()
      .post('/api/v1/files')
      .send({ project_id: projectId, filename: `resilience-${seq}.txt` });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const deliveriesFor = async (fileId: string): Promise<Delivery[]> => {
    const res = await asUser().get(
      `/api/v1/webhook-deliveries?webhook_id=${webhookId}&limit=100`
    );
    expect(res.status).toBe(200);
    return (res.body.data as Delivery[]).filter((delivery) => {
      return delivery.payload.resource_id === fileId;
    });
  };

  const settledDelivery = async (fileId: string): Promise<Delivery> => {
    return pollFor({
      read: () => {
        return deliveriesFor(fileId);
      },
      pick: ([delivery]) => {
        return delivery?.status === 'completed' ? delivery : undefined;
      },
    });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'evtresilience',
      policyActions: [
        'agents:CreateAgentGeneration',
        'tools:CallTool',
        'files:CreateFile',
        'files:GetFile',
        'webhooks:CreateWebhook',
        'webhooks:ListWebhookDeliveries',
        'tools:CreateTool',
        'tools:DeleteTool',
        'orchestrations:CreateOrchestration',
        'orchestrations:StartRun',
        'exceptions:ListExceptions',
        'conversations:CreateConversation',
        'conversations:DeleteConversation',
      ],
      createNoPermUser: false,
    });
    adminToken = setup.adminToken;
    userToken = setup.userToken;
    projectId = setup.projectId;

    const hook = await asUser()
      .post('/api/v1/webhooks')
      .send({
        project_id: projectId,
        name: 'resilience-hook',
        url: 'https://example.com/resilience',
        events: ['files.created'],
        policy_ids: [setup.policyId],
      });
    expect(hook.status).toBe(201);
    webhookId = hook.body.id;
  });

  beforeEach(() => {
    jest.spyOn(global, 'fetch').mockImplementation(() => {
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('POST /api/v1/files → storing the event', () => {
    test('a failure rolls the file back: neither exists without the other', async () => {
      const store = db.QueueItem.bulkCreate.bind(db.QueueItem);
      const down = jest
        .spyOn(db.QueueItem, 'bulkCreate')
        .mockImplementation((items, options) => {
          return JSON.stringify(items).includes('"files.created"')
            ? Promise.reject(new Error('database is down'))
            : store(items, options);
        });
      const res = await asUser()
        .post('/api/v1/files')
        .send({ project_id: projectId, filename: 'never-stored.txt' });
      down.mockRestore();

      expect(res.status).toBe(500);
      expect(
        await db.File.count({ where: { path: '/never-stored.txt' } })
      ).toBe(0);
    });
  });

  describe('DELETE /api/v1/conversations/{id} → the project lookup', () => {
    test('a failure keeps the conversation, to be deleted again', async () => {
      const created = await asUser()
        .post('/api/v1/conversations')
        .send({ project_id: projectId });
      expect(created.status).toBe(201);
      const path = `/api/v1/conversations/${created.body.id}`;

      const down = jest
        .spyOn(db.Project, 'findByPk')
        .mockRejectedValue(new Error('database is down'));
      const refused = await asUser().delete(path);
      down.mockRestore();
      expect(refused.status).toBe(500);

      const removed = await asUser().delete(path);
      expect(removed.status).toBe(204);
    });
  });

  describe('POST /api/v1/files → the webhook subscription lookup', () => {
    test('a transient failure does not lose the delivery', async () => {
      const blip = jest
        .spyOn(db.Webhook, 'findAll')
        .mockRejectedValueOnce(new Error('connection terminated'));

      const fileId = await createFile();
      // `Webhook.findOne` runs through `findAll`, so the deliveries read below
      // would take the rejection if it ran before the event pipeline's lookup.
      await pollUntil({
        read: () => {
          return blip.mock.calls.length;
        },
        done: (calls) => {
          return calls > 0;
        },
      });
      await settledDelivery(fileId);

      expect(await deliveriesFor(fileId)).toHaveLength(1);
    });

    test('an outage delays the delivery', async () => {
      const down = jest
        .spyOn(db.Webhook, 'findAll')
        .mockRejectedValue(new Error('database is down'));

      // More than one batch of the worker fails with it.
      for (let i = 0; i < 6; i += 1) await createFile();
      const fileId = await createFile();
      await failedAttempt({ subscriber: 'webhooks', resourceId: fileId });
      down.mockRestore();
      expect(await deliveriesFor(fileId)).toHaveLength(0);

      await recovered('webhooks');
      await settledDelivery(fileId);
      expect(await deliveriesFor(fileId)).toHaveLength(1);
    });
  });

  describe("POST /api/v1/files → the subscriber's policy read", () => {
    test('a transient failure does not lose the delivery', async () => {
      const blip = jest
        .spyOn(policiesAllow, 'policiesAllow')
        .mockRejectedValueOnce(new Error('connection terminated'));

      const fileId = await createFile();
      await pollUntil({
        read: () => {
          return blip.mock.calls.length;
        },
        done: (calls) => {
          return calls > 0;
        },
      });
      await settledDelivery(fileId);

      expect(await deliveriesFor(fileId)).toHaveLength(1);
    });

    test('an outage delays the delivery', async () => {
      const down = jest
        .spyOn(policiesAllow, 'policiesAllow')
        .mockRejectedValue(new Error('database is down'));

      const fileId = await createFile();
      await failedAttempt({ subscriber: 'webhooks', resourceId: fileId });
      down.mockRestore();
      expect(await deliveriesFor(fileId)).toHaveLength(0);

      await recovered('webhooks');
      await settledDelivery(fileId);
      expect(await deliveriesFor(fileId)).toHaveLength(1);
    });
  });

  describe('POST /api/v1/files → the delivery row write', () => {
    test('a transient failure writes the row once, on the retry', async () => {
      jest
        .spyOn(db.WebhookDelivery, 'create')
        .mockRejectedValueOnce(new Error('deadlock detected'));

      const fileId = await createFile();
      const delivery = await settledDelivery(fileId);

      expect(delivery.attempts).toBe(1);
      expect(await deliveriesFor(fileId)).toHaveLength(1);
    });

    test('an outage delays the row, written once', async () => {
      const down = jest
        .spyOn(db.WebhookDelivery, 'create')
        .mockRejectedValue(new Error('database is down'));

      const fileId = await createFile();
      await failedAttempt({ subscriber: 'webhooks', resourceId: fileId });
      down.mockRestore();
      expect(await deliveriesFor(fileId)).toHaveLength(0);

      await recovered('webhooks');
      await settledDelivery(fileId);
      expect(await deliveriesFor(fileId)).toHaveLength(1);
    });
  });

  describe('POST /api/v1/files → the first delivery attempt', () => {
    test('a crashed attempt leaves the row to the sweep and is not a lost event', async () => {
      // Bookkeeping failing, not the endpoint: the read that prepares the
      // attempt rejects after the row is written.
      jest
        .spyOn(db.Webhook, 'findByPk')
        .mockRejectedValueOnce(new Error('connection terminated'));

      const fileId = await createFile();
      await pollUntil({
        read: () => {
          return deliveriesFor(fileId);
        },
        done: (deliveries) => {
          return deliveries.length === 1;
        },
      });

      // The row still holds the lease the crashed attempt took; once it lapses
      // the sweep delivers it.
      await sweepDueWebhookDeliveries({
        now: new Date(Date.now() + 2 * 60 * 1000),
      });
      const delivery = await settledDelivery(fileId);
      expect(delivery.attempts).toBe(1);
    });
  });

  describe('POST /api/v1/orchestration-runs → the playbook execution it settles', () => {
    test('an outage is counted, and left to the recheck of the parked execution', async () => {
      const orchestration = await asUser()
        .post('/api/v1/orchestrations')
        .send({
          project_id: projectId,
          name: 'resilience-inert',
          nodes: [{ id: 'noop', type: 'transform', expression: 42 }],
          edges: [],
        });
      expect(orchestration.status).toBe(201);
      jest
        .spyOn(db.PlaybookExecution, 'findAll')
        .mockRejectedValue(new Error('database is down'));
      const before = droppedEventCount({ stage: 'playbook_execution_settle' });

      const run = await asUser()
        .post('/api/v1/orchestration-runs')
        .send({ wait: true, orchestration_id: orchestration.body.id });
      expect(run.body.status).toBe('completed');

      const dropped = await pollUntil({
        read: () => {
          return droppedEventCount({ stage: 'playbook_execution_settle' });
        },
        done: (count) => {
          return count !== before;
        },
      });
      expect(dropped).toBe(before + 1);
    });
  });

  describe('POST /api/v1/orchestration-runs → the exception filed for a failed run', () => {
    const runFailingOrchestration = async (): Promise<string> => {
      const tool = await asUser()
        .post('/api/v1/tools')
        .send({
          project_id: projectId,
          name: `resilience-gone-${(seq += 1)}`,
          type: 'http',
          execute: { url: 'https://example.com/gone', method: 'POST' },
        });
      expect(tool.status).toBe(201);
      const orchestration = await asUser()
        .post('/api/v1/orchestrations')
        .send({
          project_id: projectId,
          name: `resilience-failing-${seq}`,
          nodes: [
            {
              id: 'boom',
              type: 'tool',
              tool_id: tool.body.id,
              input_mapping: {},
            },
          ],
          edges: [],
        });
      expect(orchestration.status).toBe(201);
      // Deleted after the graph is written, so the node fails at run time.
      const deleted = await authenticatedTestClient(adminToken).delete(
        `/api/v1/tools/${tool.body.id}`
      );
      expect(deleted.status).toBe(204);

      const run = await asUser().post('/api/v1/orchestration-runs').send({
        wait: true,
        orchestration_id: orchestration.body.id,
        input: {},
      });
      expect(run.status).toBe(201);
      expect(run.body.status).toBe('failed');
      return run.body.id;
    };

    const runFailedException = async (runId: string) => {
      const res = await asUser().get(
        `/api/v1/exceptions?project_id=${projectId}&kind=run_failed`
      );
      expect(res.status).toBe(200);
      return (
        res.body.data as Array<{ orchestration_run_id: string | null }>
      ).find((exception) => {
        return exception.orchestration_run_id === runId;
      });
    };

    test('a transient failure still files the exception', async () => {
      jest
        .spyOn(db.ExceptionItem, 'create')
        .mockRejectedValueOnce(new Error('deadlock detected'));

      const runId = await runFailingOrchestration();

      await pollFor({
        read: () => {
          return runFailedException(runId);
        },
        pick: (exception) => {
          return exception;
        },
      });
    });

    test('an outage delays the exception', async () => {
      const down = jest
        .spyOn(db.ExceptionItem, 'create')
        .mockRejectedValue(new Error('database is down'));

      const runId = await runFailingOrchestration();
      await failedAttempt({ subscriber: 'exceptions', resourceId: runId });
      down.mockRestore();
      expect(await runFailedException(runId)).toBeUndefined();

      await recovered('exceptions');
      expect(await runFailedException(runId)).toBeDefined();
    });
  });
});
