import { db } from 'src/db';
import { turnQueue } from 'src/lib/channelQueueNames';
import { enqueue } from 'src/lib/queue';

import {
  outcomesOf,
  settledOutcomes,
} from '../../fixtures/channels/channelFlow';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import { KIND_DRIVERS } from '../../fixtures/channels/kindDrivers';
import { stubCompletion } from '../../fixtures/stubChatProvider';

// What a worker does with a turn another left recorded and unsettled. The
// states are written as a crash leaves them; `channelCrash.test.ts` kills one.

const [driver] = KIND_DRIVERS;

let flow: Awaited<ReturnType<typeof startChannelFlow>>;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'chrecover' });
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
});

/** Runs one message to its end, then leaves its event as it was meanwhile. */
const leaveUnsettled = async (args: {
  action: 'agent' | 'oneshot';
  answer: Record<string, unknown>;
}) => {
  let turn: object | null = null;
  flow.answerWith(async () => {
    const row = await db.ChannelInbound.findOne({
      where: { status: 'pending' },
      rejectOnEmpty: true,
    });
    turn = row.turn;
    return args.answer;
  });
  const { channelId, write } = await flow.connect({
    driver,
    default: { action: args.action },
  });
  await write({ text: 'Hi' });
  await settledOutcomes({ channelId, events: 1 });
  const row = await db.ChannelInbound.findOne({
    where: { source: 'provider' },
    order: [['id', 'DESC']],
    rejectOnEmpty: true,
  });
  await db.ChannelDelivery.destroy({ where: { channelId: row.channelId } });
  await db.ConversationMessage.destroy({ where: { role: 'assistant' } });
  await row.update({ status: 'pending', error: null, reason: null, turn });
  flow.reset();
  return { channelId, row };
};

const takeOver = (row: InstanceType<(typeof db)['ChannelInbound']>) => {
  return enqueue({
    queue: turnQueue,
    payload: { inbound_id: row.id },
  });
};

const texts = () => {
  return flow.posts(driver).map(({ text }) => {
    return text;
  });
};

test.each(['agent', 'oneshot'] as const)(
  'sends the answer %s gave before the crash, and runs nothing again',
  async (action) => {
    const { channelId, row } = await leaveUnsettled({
      action,
      answer: stubCompletion({ content: 'Given once' }),
    });

    await takeOver(row);

    const outcomes = await settledOutcomes({ channelId, events: 1 });
    expect(outcomes[0].status).toBe('answered');
    expect(texts()).toEqual(['Given once']);
    expect(flow.modelRequests).toEqual([]);
  }
);

test('ends a turn that failed before the crash, and runs nothing again', async () => {
  const { channelId, row } = await leaveUnsettled({
    action: 'agent',
    answer: { error: 'not a completion' },
  });

  await takeOver(row);

  const outcomes = await settledOutcomes({ channelId, events: 1 });
  expect(outcomes[0].status).toBe('failed');
  expect(texts()).toHaveLength(1);
  expect(flow.modelRequests).toEqual([]);
});

test.each([
  [
    'its process stopped',
    {
      status: 'failed',
      error: { code: 'GENERATION_INTERRUPTED', message: '' },
    },
  ],
  [
    'its worker’s lease lapsed',
    { status: 'running', leaseToken: 'gone', leaseExpiresAt: new Date(0) },
  ],
])('runs a turn again when %s', async (_, left) => {
  const { channelId, row } = await leaveUnsettled({
    action: 'agent',
    answer: stubCompletion({ content: 'lost' }),
  });
  await db.Generation.update(left, {
    where: { publicId: row.generationPublicId ?? '' },
  });

  await takeOver(row);

  await settledOutcomes({ channelId, events: 1 });
  expect(texts()).toEqual(['You said: Hi']);
  expect(flow.modelRequests).toHaveLength(1);
});

test('leaves alone an event already settled', async () => {
  const { channelId, row } = await leaveUnsettled({
    action: 'agent',
    answer: stubCompletion({ content: 'x' }),
  });
  await row.update({ status: 'answered' });

  await takeOver(row);
  const next = await leaveUnsettled({
    action: 'agent',
    answer: stubCompletion({ content: 'y' }),
  });
  await takeOver(next.row);
  await settledOutcomes({ channelId: next.channelId, events: 1 });

  expect(texts()).toEqual(['y']);
  expect(await outcomesOf(channelId)).toMatchObject([{ status: 'answered' }]);
});
