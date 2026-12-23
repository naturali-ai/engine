import { db } from 'src/db';
import { eventQueueOf } from 'src/lib/eventOutbox';
import { drainQueue } from 'src/lib/queue';
import { sweepDueWebhookDeliveries } from 'src/lib/webhookDispatcher';
import { queueUnqueuedDeliveries } from 'src/lib/webhookUnqueuedDeliveries';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient } from '../../testClient';

/**
 * What a webhook delivery keeps on the internal queue. This process's own
 * workers are off, so an event is matched and a delivery sent only at a drain
 * the test makes, and a drain past a lapsed lease is another worker finding the
 * first one dead.
 */

const QUEUE = 'webhook_deliveries';

/** Before any clock, so a lease set to it has lapsed for every reader. */
const LONG_AGO = new Date('2020-01-01T00:00:00.000Z');

/** More than one process sends at once. */
const MANY = 55;

const WORKER_SWITCHES = [
  'EVENT_WORKER_DISABLED',
  'WEBHOOK_SCHEDULER_DISABLED',
] as const;

type Delivery = {
  id: string;
  status: string;
  status_code: number | null;
  attempts: number;
  next_attempt_at: string | null;
};

describe('Webhook deliveries on the internal queue', () => {
  let token: string;
  let projectId: string;
  let policyId: string;
  let answers: Map<string, () => Promise<Response>>;
  let fetchMock: jest.SpyInstance;
  let seq = 0;

  const asUser = () => {
    return authenticatedTestClient(token);
  };

  const createWebhook = async () => {
    seq += 1;
    const url = `https://example.com/queue-${seq}`;
    const res = await asUser()
      .post('/api/v1/webhooks')
      .send({
        project_id: projectId,
        name: `queue-hook-${seq}`,
        url,
        events: ['files.created'],
        policy_ids: [policyId],
      });
    expect(res.status).toBe(201);
    return { id: res.body.id as string, secret: res.body.secret, url };
  };

  const createFile = async (): Promise<void> => {
    seq += 1;
    const res = await asUser()
      .post('/api/v1/files')
      .send({ project_id: projectId, filename: `queue-${seq}.txt` });
    expect(res.status).toBe(201);
  };

  /** Another process matching what this one stored. */
  const matchEvents = async () => {
    while ((await drainQueue({ queue: eventQueueOf('webhooks') })) > 0);
  };

  const deliveriesOf = async (webhookId: string): Promise<Delivery[]> => {
    const res = await asUser().get(
      `/api/v1/webhook-deliveries?webhook_id=${webhookId}&limit=100`
    );
    expect(res.status).toBe(200);
    return res.body.data;
  };

  const readDelivery = async (id: string): Promise<Delivery> => {
    const res = await asUser().get(`/api/v1/webhook-deliveries/${id}`);
    expect(res.status).toBe(200);
    return res.body;
  };

  /** A webhook, the event it received and its one delivery, not yet sent. */
  const queuedDelivery = async () => {
    const webhook = await createWebhook();
    await createFile();
    await matchEvents();
    const [delivery, ...others] = await deliveriesOf(webhook.id);
    expect(others).toHaveLength(0);
    return { webhook, delivery };
  };

  const redeliver = async (id: string) => {
    return asUser().post(`/api/v1/webhook-deliveries/${id}/redeliver`);
  };

  const itemOf = async (id: string) => {
    const row = await db.WebhookDelivery.findOne({ where: { publicId: id } });
    const items = await db.QueueItem.findAll({ where: { queue: QUEUE } });
    return {
      rowId: row!.id as number,
      item: items.find(({ payload }) => {
        return payload.delivery_id === row!.id;
      }),
    };
  };

  const lapseLease = async (id: string) => {
    const { item } = await itemOf(id);
    expect(item?.claimedAt).not.toBeNull();
    await item!.update({ leaseExpiresAt: LONG_AGO });
  };

  const callsTo = (url: string): number => {
    return fetchMock.mock.calls.filter(([called]) => {
      return called === url;
    }).length;
  };

  const waitForCalls = async (url: string, count: number) => {
    await pollUntil({
      read: () => {
        return callsTo(url);
      },
      done: (calls) => {
        return calls >= count;
      },
    });
  };

  /** Requests to `url` stay open until `answer` is called. */
  const holdOpen = (url: string) => {
    let answer = (_status: number): void => {};
    const status = new Promise<number>((resolve) => {
      answer = resolve;
    });
    answers.set(url, async () => {
      return new Response('{}', { status: await status });
    });
    return { answer };
  };

  const failStoringItems = () => {
    const store = db.QueueItem.bulkCreate.bind(db.QueueItem);
    return jest
      .spyOn(db.QueueItem, 'bulkCreate')
      .mockImplementation((items, options) => {
        return JSON.stringify(items).includes('delivery_id')
          ? Promise.reject(new Error('database is down'))
          : store(items, options);
      });
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'whqueue',
      policyActions: [
        'files:CreateFile',
        'files:GetFile',
        'webhooks:CreateWebhook',
        'webhooks:DeleteWebhook',
        'webhooks:ListWebhookDeliveries',
        'webhooks:GetWebhookDelivery',
        'webhooks:RedeliverWebhookDelivery',
      ],
      createNoPermUser: false,
    });
    token = setup.userToken;
    projectId = setup.projectId;
    policyId = setup.policyId;
  });

  beforeEach(() => {
    for (const name of WORKER_SWITCHES) process.env[name] = 'true';
    answers = new Map();
    fetchMock = jest.spyOn(global, 'fetch').mockImplementation((url) => {
      const answer = answers.get(String(url));
      return answer?.() ?? Promise.resolve(new Response('{}'));
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    for (const name of WORKER_SWITCHES) delete process.env[name];
    await db.Webhook.destroy({ where: {} });
    await db.QueueItem.destroy({ where: { queue: QUEUE } });
  });

  describe('what is stored', () => {
    test('a delivery holds one item, naming it and nothing it carries', async () => {
      const { delivery, webhook } = await queuedDelivery();
      expect(callsTo(webhook.url)).toBe(0);
      expect(delivery).toMatchObject({ status: 'queued', attempts: 0 });

      const { item, rowId } = await itemOf(delivery.id);
      expect(item?.payload).toEqual({ delivery_id: rowId });
      expect(item?.availableAt.toISOString()).toBe(delivery.next_attempt_at);

      expect(await sweepDueWebhookDeliveries()).toBe(1);
      expect(await readDelivery(delivery.id)).toMatchObject({
        status: 'completed',
        attempts: 1,
        next_attempt_at: null,
      });
      expect((await itemOf(delivery.id)).item).toBeUndefined();
    });

    test('a redelivery holds its own', async () => {
      const { delivery } = await queuedDelivery();
      await sweepDueWebhookDeliveries();

      const copy = await redeliver(delivery.id);
      expect(copy.status).toBe(202);
      const { item, rowId } = await itemOf(copy.body.id);
      expect(item?.payload).toEqual({ delivery_id: rowId });
    });

    test('no delivery is written without its item', async () => {
      const { delivery, webhook } = await queuedDelivery();

      const down = failStoringItems();
      expect((await redeliver(delivery.id)).status).toBe(500);
      await createFile();
      await matchEvents();
      expect(await deliveriesOf(webhook.id)).toHaveLength(1);
      down.mockRestore();

      await drainQueue({
        queue: eventQueueOf('webhooks'),
        now: new Date(Date.now() + 60_000),
      });
      expect(await deliveriesOf(webhook.id)).toHaveLength(2);
    });
  });

  describe('a refused delivery', () => {
    test('waits in its item until next_attempt_at, and leaves none at the cap', async () => {
      const { delivery, webhook } = await queuedDelivery();
      answers.set(webhook.url, async () => {
        return new Response('no', { status: 503 });
      });

      for (const attempts of [1, 2]) {
        await sweepDueWebhookDeliveries({
          now: new Date(Date.now() + 10 * 60_000),
        });
        const refused = await readDelivery(delivery.id);
        expect(refused).toMatchObject({
          status: 'queued',
          status_code: 503,
          attempts,
        });
        const { item } = await itemOf(delivery.id);
        expect(item?.claimedAt).toBeNull();
        expect(item?.availableAt.toISOString()).toBe(refused.next_attempt_at);
      }

      await sweepDueWebhookDeliveries({
        now: new Date(Date.now() + 10 * 60_000),
      });
      expect(await readDelivery(delivery.id)).toMatchObject({
        status: 'failed',
        attempts: 3,
        next_attempt_at: null,
      });
      expect((await itemOf(delivery.id)).item).toBeUndefined();
    });
  });

  describe('an outage of the database', () => {
    test('costs the delivery no attempt: it is sent once it ends', async () => {
      const { delivery, webhook } = await queuedDelivery();
      // The sanctioned force-failure stub: no real read fails on demand.
      const down = jest
        .spyOn(db.Webhook, 'findByPk')
        .mockRejectedValue(new Error('database is down'));
      await sweepDueWebhookDeliveries();
      down.mockRestore();

      expect(callsTo(webhook.url)).toBe(0);
      expect(await readDelivery(delivery.id)).toEqual(delivery);
      const { item } = await itemOf(delivery.id);
      expect(item).toMatchObject({ claimedAt: null, failures: 1 });
      expect(item!.availableAt.getTime()).toBeGreaterThan(
        new Date(delivery.next_attempt_at!).getTime()
      );

      await sweepDueWebhookDeliveries({ now: new Date(Date.now() + 60_000) });
      expect(await readDelivery(delivery.id)).toMatchObject({
        status: 'completed',
        attempts: 1,
      });
    });
  });

  describe('a worker killed while it sends', () => {
    test('another sends again, and the first records nothing', async () => {
      const { delivery, webhook } = await queuedDelivery();
      const first = holdOpen(webhook.url);
      const killed = sweepDueWebhookDeliveries();
      await waitForCalls(webhook.url, 1);

      expect(await sweepDueWebhookDeliveries()).toBe(0);
      await lapseLease(delivery.id);
      answers.delete(webhook.url);
      expect(await sweepDueWebhookDeliveries()).toBe(1);
      const sent = await readDelivery(delivery.id);
      expect(sent).toMatchObject({ status: 'completed', attempts: 1 });

      first.answer(500);
      await killed;
      expect(await readDelivery(delivery.id)).toEqual(sent);
      expect(callsTo(webhook.url)).toBe(2);
    });
  });

  describe('a delivery whose webhook is deleted', () => {
    test('is not sent, and leaves no item', async () => {
      const { webhook } = await queuedDelivery();
      const deleted = await asUser().delete(`/api/v1/webhooks/${webhook.id}`);
      expect(deleted.status).toBe(204);

      expect(await sweepDueWebhookDeliveries()).toBe(1);
      expect(callsTo(webhook.url)).toBe(0);
      expect(await db.QueueItem.count({ where: { queue: QUEUE } })).toBe(0);
    });
  });

  describe('deliveries beside each other', () => {
    test('one waiting for its answer holds back no other of its webhook', async () => {
      const { delivery, webhook } = await queuedDelivery();
      const slow = holdOpen(webhook.url);
      const sending = sweepDueWebhookDeliveries();
      await waitForCalls(webhook.url, 1);

      answers.delete(webhook.url);
      const later = await redeliver(delivery.id);
      await sweepDueWebhookDeliveries();
      expect((await readDelivery(later.body.id)).status).toBe('completed');
      expect((await readDelivery(delivery.id)).status).toBe('queued');

      slow.answer(200);
      await sending;
      expect((await readDelivery(delivery.id)).status).toBe('completed');
    });

    test('a claim under way takes no slot from the next one', async () => {
      const { delivery, webhook } = await queuedDelivery();
      answers.set(webhook.url, async () => {
        return new Response('no', { status: 503 });
      });
      await sweepDueWebhookDeliveries();

      // The first finds the retry not yet due.
      const claimed = await Promise.all([
        sweepDueWebhookDeliveries({ now: new Date(0) }),
        sweepDueWebhookDeliveries({ now: new Date(Date.now() + 60_000) }),
      ]);
      expect(claimed).toEqual([0, 1]);
      expect((await readDelivery(delivery.id)).attempts).toBe(2);
    });

    test('a dead endpoint leaves the others their slots', async () => {
      const dead = await queuedDelivery();
      for (let copy = 1; copy < MANY; copy += 1) {
        expect((await redeliver(dead.delivery.id)).status).toBe(202);
      }
      const live = await createWebhook();
      await db.Webhook.update(
        { active: false },
        { where: { publicId: dead.webhook.id } }
      );
      await createFile();
      await matchEvents();

      const hung = holdOpen(dead.webhook.url);
      const sending = sweepDueWebhookDeliveries();
      await waitForCalls(live.url, 1);
      await pollUntil({
        read: async () => {
          return (await deliveriesOf(live.id))[0].status;
        },
        done: (status) => {
          return status === 'completed';
        },
      });
      const held = callsTo(dead.webhook.url);
      expect(held).toBeGreaterThan(1);
      expect(held).toBeLessThan(MANY / 2);

      // A second drain finds its share taken.
      expect(await sweepDueWebhookDeliveries()).toBe(0);
      expect(callsTo(dead.webhook.url)).toBe(held);

      hung.answer(200);
      await sending;
      while ((await sweepDueWebhookDeliveries()) > 0);
      expect(callsTo(dead.webhook.url)).toBe(MANY);
    });
  });

  describe('what the previous release leaves', () => {
    /** Rows as it writes them: with no item. */
    const unqueued = async (args: {
      webhookId: string;
      count: number;
      status?: 'queued' | 'completed';
    }) => {
      const webhook = await db.Webhook.findOne({
        where: { publicId: args.webhookId },
      });
      const rows = [];
      for (let i = 0; i < args.count; i += 1) {
        rows.push(
          await db.WebhookDelivery.create({
            webhookId: webhook!.id,
            eventType: 'files.created',
            payload: { event: 'files.created' },
            status: args.status ?? 'queued',
            nextAttemptAt: i % 2 === 0 ? new Date() : null,
          })
        );
      }
      return rows;
    };

    const later = () => {
      return new Date(Date.now() + 2 * 60_000);
    };

    test('a pending delivery is sent once', async () => {
      const webhook = await createWebhook();
      const pending = await unqueued({ webhookId: webhook.id, count: 2 });
      await unqueued({ webhookId: webhook.id, count: 1, status: 'completed' });

      // Just written: the process that wrote it may be sending it.
      expect(await queueUnqueuedDeliveries()).toBe(0);
      expect(await queueUnqueuedDeliveries({ now: later() })).toBe(2);
      expect(await queueUnqueuedDeliveries({ now: later() })).toBe(2);

      expect(await sweepDueWebhookDeliveries()).toBe(2);
      expect(callsTo(webhook.url)).toBe(2);
      for (const { publicId } of pending) {
        expect((await readDelivery(publicId)).status).toBe('completed');
      }
      expect(await queueUnqueuedDeliveries({ now: later() })).toBe(0);
    });

    test('a backlog of queued ones does not hide it', async () => {
      const webhook = await createWebhook();
      await unqueued({ webhookId: webhook.id, count: 101 });

      expect(await queueUnqueuedDeliveries({ now: later() })).toBe(100);
      expect(await queueUnqueuedDeliveries({ now: later() })).toBe(1);
      expect(await db.QueueItem.count({ where: { queue: QUEUE } })).toBe(101);
    });
  });
});
