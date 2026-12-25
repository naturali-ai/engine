import { randomUUID } from 'node:crypto';

import { db } from 'src/db';
import type { Transaction } from 'src/lib/dbTransaction';
import {
  emitEvents,
  eventBus,
  type NaturaliEngineEvent,
} from 'src/lib/eventBus';
import { eventQueueOf, type EventSubscriber } from 'src/lib/eventOutbox';
import { asCustomEventName } from 'src/lib/naturaliEngineEvents';
import { claimItems, drainQueue, enqueue } from 'src/lib/queue';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/**
 * What a stored event survives. `EVENT_WORKER_DISABLED` keeps the emitting
 * process from running what it stores, which is what one killed right after its
 * commit leaves behind; `drainQueue` is then another process's worker. A worker
 * killed at a later step is written rather than caused: a claim nobody renews,
 * or an item whose subscriber already wrote its rows.
 */

const LEASE_MS = 60_000;

const later = (ms: number) => {
  return new Date(Date.now() + ms);
};

describe('Durable platform events', () => {
  let token: string;
  let projectId: string;
  let projectDbId: number;
  let webhookId: string;
  let triggerId: string;
  let seq = 0;

  const asUser = () => {
    return authenticatedTestClient(token);
  };

  const createFile = async (): Promise<string> => {
    seq += 1;
    const res = await asUser()
      .post('/api/v1/files')
      .send({ project_id: projectId, filename: `durable-${seq}.txt` });
    expect(res.status).toBe(201);
    return res.body.id;
  };

  const itemsAbout = async (args: {
    subscriber: EventSubscriber;
    resourceId: string;
  }) => {
    const items = await db.QueueItem.findAll({
      where: { queue: eventQueueOf(args.subscriber).name },
      order: [['id', 'ASC']],
    });
    return items.filter((item) => {
      return item.payload.resourceId === args.resourceId;
    });
  };

  const deliveriesOf = async (resourceId: string) => {
    const res = await asUser().get(
      `/api/v1/webhook-deliveries?webhook_id=${webhookId}&limit=100`
    );
    expect(res.status).toBe(200);
    const deliveries = res.body.data as Array<{
      event_type: string;
      payload: { id: string; resource_id: string };
    }>;
    return deliveries.filter((delivery) => {
      return delivery.payload.resource_id === resourceId;
    });
  };

  const firingsOf = async (resourceId: string) => {
    const res = await asUser().get(
      `/api/v1/trigger-firings?trigger_id=${triggerId}&limit=100`
    );
    expect(res.status).toBe(200);
    return (
      res.body.data as Array<{ status: string; input: { resource_id: string } }>
    ).filter((firing) => {
      return firing.input.resource_id === resourceId;
    });
  };

  /** Another process's worker, until the subscriber's due items are run. */
  const drainAll = async (args: {
    subscriber: EventSubscriber;
    now?: Date;
  }) => {
    const queue = eventQueueOf(args.subscriber);
    while ((await drainQueue({ queue, now: args.now })) > 0);
  };

  const expectDeliveredOnce = async (resourceId: string) => {
    expect(await deliveriesOf(resourceId)).toHaveLength(1);
    const [firing, ...others] = await pollUntil({
      read: () => {
        return firingsOf(resourceId);
      },
      done: ([first]) => {
        return first?.status === 'completed';
      },
    });
    expect(firing.status).toBe('completed');
    expect(others).toHaveLength(0);
  };

  beforeAll(async () => {
    // Before any write: a drain kicked by a setup event re-drains on its own
    // and would run what a test stores.
    process.env.EVENT_WORKER_DISABLED = 'true';
    const setup = await setupProjectWithUsers({
      prefix: 'evtdur',
      policyActions: [
        'files:CreateFile',
        'files:GetFile',
        'files:UpdateFileMetadata',
        'webhooks:CreateWebhook',
        'webhooks:ListWebhookDeliveries',
        'triggers:CreateTrigger',
        'triggers:ListTriggerFirings',
        'orchestrations:CreateOrchestration',
        'orchestrations:StartRun',
      ],
      createNoPermUser: false,
    });
    token = setup.userToken;
    projectId = setup.projectId;
    projectDbId = (await db.Project.findOne({
      where: { publicId: projectId },
    }))!.id as number;

    const webhook = await asUser()
      .post('/api/v1/webhooks')
      .send({
        project_id: projectId,
        name: 'durable-hook',
        url: 'https://example.com/durable',
        events: ['files.*'],
        policy_ids: [setup.policyId],
      });
    expect(webhook.status).toBe(201);
    webhookId = webhook.body.id;

    const orchestration = await asUser()
      .post('/api/v1/orchestrations')
      .send({
        project_id: projectId,
        name: 'durable-target',
        nodes: [{ id: 'noop', type: 'transform', expression: 42 }],
        edges: [],
      });
    expect(orchestration.status).toBe(201);
    const trigger = await asUser()
      .post('/api/v1/triggers')
      .send({
        project_id: projectId,
        name: 'durable-trigger',
        type: 'event',
        events: ['files.created'],
        policy_ids: [setup.policyId],
        target_type: 'orchestration',
        target_id: orchestration.body.id,
      });
    expect(trigger.status).toBe(201);
    triggerId = trigger.body.id;
  });

  afterAll(() => {
    delete process.env.EVENT_WORKER_DISABLED;
  });

  beforeEach(() => {
    jest.spyOn(global, 'fetch').mockImplementation(() => {
      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('a process killed at each step', () => {
    test('after the commit: another worker delivers and fires once', async () => {
      const fileId = await createFile();
      expect(await deliveriesOf(fileId)).toHaveLength(0);
      expect(await firingsOf(fileId)).toHaveLength(0);

      await drainAll({ subscriber: 'webhooks' });
      await drainAll({ subscriber: 'triggers' });

      await expectDeliveredOnce(fileId);
      expect(
        await itemsAbout({ subscriber: 'webhooks', resourceId: fileId })
      ).toHaveLength(0);
    });

    test('holding the event: it is run once its lease lapses', async () => {
      const fileId = await createFile();
      for (const subscriber of ['webhooks', 'triggers'] as const) {
        const queue = eventQueueOf(subscriber);
        expect(await claimItems({ queue, limit: 100 })).not.toHaveLength(0);
        await drainAll({ subscriber });
      }
      expect(await deliveriesOf(fileId)).toHaveLength(0);

      const now = later(2 * LEASE_MS);
      await drainAll({ subscriber: 'webhooks', now });
      await drainAll({ subscriber: 'triggers', now });

      await expectDeliveredOnce(fileId);
    });

    test('with the rows written, the event unacknowledged: nothing is doubled', async () => {
      const fileId = await createFile();
      for (const subscriber of ['webhooks', 'triggers'] as const) {
        const [item] = await itemsAbout({ subscriber, resourceId: fileId });
        const { payload } = item;
        await drainAll({ subscriber });
        await enqueue({ queue: eventQueueOf(subscriber), payload });
        await drainAll({ subscriber });
      }

      await expectDeliveredOnce(fileId);
    });
  });

  describe('the order of one resource', () => {
    test('holds through a failed attempt', async () => {
      const fileId = await createFile();
      const renamed = await asUser()
        .patch(`/api/v1/files/${fileId}/metadata`)
        .send({ metadata: { step: 'second' } });
      expect(renamed.status).toBe(200);

      const down = jest
        .spyOn(db.Webhook, 'findAll')
        .mockRejectedValue(new Error('database is down'));
      await drainAll({ subscriber: 'webhooks' });
      down.mockRestore();
      expect(await deliveriesOf(fileId)).toHaveLength(0);

      await drainAll({ subscriber: 'webhooks', now: later(LEASE_MS) });
      expect(await deliveriesOf(fileId)).toHaveLength(2);
      // By row: two of one millisecond have no order in the listing.
      const written = await db.WebhookDelivery.findAll({
        where: { payload: { resource_id: fileId } },
        order: [['id', 'ASC']],
      });
      expect(
        written.map((delivery) => {
          return delivery.eventType;
        })
      ).toEqual(['files.created', 'files.updated']);
    });
  });

  describe('a rolled back write', () => {
    const eventAbout = (resourceId: string): NaturaliEngineEvent => {
      return {
        id: randomUUID(),
        type: asCustomEventName({ name: 'durable.rolled_back' }),
        projectId: projectDbId,
        projectPublicId: projectId,
        resourceType: 'file',
        resourceId,
        name: `srn:project/${projectId}/file/${resourceId}`,
        data: {},
        timestamp: new Date().toISOString(),
      };
    };

    const announced = async (action: () => Promise<unknown>) => {
      const seen: string[] = [];
      const listener = (event: NaturaliEngineEvent) => {
        seen.push(event.resourceId);
      };
      eventBus.on('naturali-engine:event', listener);
      try {
        await action();
      } finally {
        eventBus.off('naturali-engine:event', listener);
      }
      return seen;
    };

    test('stores nothing and announces nothing', async () => {
      const seen = await announced(async () => {
        await expect(
          db.sequelize.transaction(async (transaction) => {
            await emitEvents({
              events: [eventAbout('file_rolled_back')],
              transaction,
            });
            throw new Error('the write failed');
          })
        ).rejects.toThrow('the write failed');
      });

      expect(seen).toEqual([]);
      expect(
        await itemsAbout({
          subscriber: 'webhooks',
          resourceId: 'file_rolled_back',
        })
      ).toHaveLength(0);
    });

    test('a savepoint announces at the outer commit, or never', async () => {
      const inSavepoint = async (args: {
        outer: Transaction;
        resourceId: string;
        fails: boolean;
      }) => {
        await db.sequelize.transaction(
          { transaction: args.outer },
          async (transaction) => {
            await emitEvents({
              events: [eventAbout(args.resourceId)],
              transaction,
            });
            if (args.fails) throw new Error('the savepoint failed');
          }
        );
      };
      const seen = await announced(async () => {
        await db.sequelize.transaction(async (outer) => {
          await inSavepoint({ outer, resourceId: 'file_kept', fails: false });
          await expect(
            inSavepoint({ outer, resourceId: 'file_dropped', fails: true })
          ).rejects.toThrow('the savepoint failed');
          expect(
            await itemsAbout({
              subscriber: 'webhooks',
              resourceId: 'file_kept',
            })
          ).toHaveLength(0);
        });
      });

      expect(seen).toEqual(['file_kept']);
      expect(
        await itemsAbout({ subscriber: 'webhooks', resourceId: 'file_kept' })
      ).toHaveLength(1);
      expect(
        await itemsAbout({ subscriber: 'webhooks', resourceId: 'file_dropped' })
      ).toHaveLength(0);
    });
  });

  describe('an event whose attempts end', () => {
    test('is printed, kept as failed, and goes with its project', async () => {
      const fileId = await createFile();
      const down = jest
        .spyOn(db.Webhook, 'findAll')
        .mockRejectedValue(new Error('database is down'));
      const { attempts } = eventQueueOf('webhooks');
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        await drainAll({
          subscriber: 'webhooks',
          now: later(attempt * 10 * LEASE_MS),
        });
      }
      down.mockRestore();

      expect(jest.spyOn(console, 'error').mock.calls).toContainEqual([
        `event dropped at event_dispatch: files.created (${fileId})`,
        expect.anything(),
      ]);
      const [item] = await itemsAbout({
        subscriber: 'webhooks',
        resourceId: fileId,
      });
      expect(item.failedAt).not.toBeNull();
      // Group key by which `deleteProject` discards it.
      expect(item.groupKey).toBe(projectId);
    });

    test.each([
      ['webhooks', 'Webhook', 'findAll'],
      ['memory_rules', 'Generation', 'findOne'],
    ] as const)(
      'its failed %s item holds neither the record nor the reply',
      async (subscriber, model, method) => {
        const event: NaturaliEngineEvent = {
          id: randomUUID(),
          type: 'generations.completed',
          projectId: projectDbId,
          projectPublicId: projectId,
          resourceType: 'generation',
          resourceId: `gen_failed_${subscriber}`,
          name: `srn:project/${projectId}/generation/gen_failed_${subscriber}`,
          path: '/authored/path.md',
          data: { id: `gen_failed_${subscriber}`, error: 'the record' },
          timestamp: new Date().toISOString(),
          assistantContent: 'the reply',
        };
        await emitEvents({ events: [event], transaction: null });
        const about = { subscriber, resourceId: event.resourceId };
        const [pending] = await itemsAbout(about);
        expect(pending.payload.data).toEqual(event.data);
        // Only the memory rules read the turn's reply.
        expect(pending.payload.assistantContent).toBe(
          subscriber === 'memory_rules' ? 'the reply' : undefined
        );

        // The subscriber's first read.
        jest
          .spyOn(db[model], method)
          .mockRejectedValue(new Error('database is down'));
        const { attempts } = eventQueueOf(subscriber);
        for (let attempt = 1; attempt <= attempts; attempt += 1) {
          await drainAll({ subscriber, now: later(attempt * 10 * LEASE_MS) });
        }

        const [failed] = await itemsAbout(about);
        expect(failed.failedAt).not.toBeNull();
        expect(failed.payload).toEqual({
          id: event.id,
          type: event.type,
          projectId: event.projectId,
          projectPublicId: event.projectPublicId,
          resourceType: event.resourceType,
          resourceId: event.resourceId,
          timestamp: event.timestamp,
        });
      }
    );
  });
});
