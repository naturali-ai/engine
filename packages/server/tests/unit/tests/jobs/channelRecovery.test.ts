import { Op } from '@ttoss/postgresdb';
import { db } from 'src/db';
import { fireAgentContinuation } from 'src/lib/agentContinuation';
import { deliveryQueue, turnQueue } from 'src/lib/channelQueueNames';
import { onTurnStoring } from 'src/lib/generatedTurnHook';
import { enqueue } from 'src/lib/queue';
import { readStoredToolContext } from 'src/lib/toolContextCarrier';
import { parseWorkAuthority } from 'src/lib/workAuthority';

import {
  outcomesOf,
  sessionOf,
  settledOutcomes,
} from '../../fixtures/channels/channelFlow';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import { KIND_DRIVERS } from '../../fixtures/channels/kindDrivers';
import { pollUntil } from '../../fixtures/poll';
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
  await db.Generation.update(
    { replyPending: true, replyStored: false },
    { where: { publicId: row.generationPublicId ?? '' } }
  );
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

test('does not bring back a reply a person deleted after the turn settled', async () => {
  const { channelId, row } = await leaveUnsettled({
    action: 'agent',
    answer: stubCompletion({ content: 'Deleted since' }),
  });
  await db.Generation.update(
    { replyPending: false },
    { where: { publicId: row.generationPublicId ?? '' } }
  );

  await takeOver(row);

  const outcomes = await settledOutcomes({ channelId, events: 1 });
  expect(outcomes[0]).toMatchObject({
    status: 'unanswered',
    reason: 'no_reply',
  });
  expect(texts()).toEqual([]);
  expect(flow.modelRequests).toEqual([]);
  const replies = await db.ConversationMessage.count({
    where: { generationPublicId: row.generationPublicId ?? '' },
  });
  expect(replies).toBe(0);
});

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

test('a turn that does not settle is reported with its attempts and what failed them', async () => {
  const held = Promise.withResolvers<void>();
  let stores = 0;
  onTurnStoring(async () => {
    stores += 1;
    if (stores === 1) throw new Error('the reply cannot be stored');
    await held.promise;
  });
  const { channelId, write } = await flow.connect({ driver });
  await write({ text: 'Hi' });

  const report = await settledOutcomes({ channelId, events: 1 }).catch(String);
  held.resolve();

  expect(report).toContain('"queue":"channel_turns"');
  expect(report).toMatch(/"attempts":2,"failures":1/);
  expect(report).toContain('Error: the reply cannot be stored');
  const [{ status }] = await settledOutcomes({ channelId, events: 1 });
  expect(status).toBe('answered');
});

test('does not send again an answer the crash left written', async () => {
  const { channelId, row } = await leaveUnsettled({
    action: 'agent',
    answer: stubCompletion({ content: 'Given once' }),
  });
  await db.ChannelDelivery.create({
    channelId: row.channelId,
    messageKey: `generation:${row.generationPublicId}`,
    surface: 'dm',
    status: 'sent',
  });

  await takeOver(row);

  const outcomes = await settledOutcomes({ channelId, events: 1 });
  expect(outcomes[0].status).toBe('answered');
  expect(texts()).toEqual([]);
});

const interrupted = { code: 'GENERATION_INTERRUPTED', message: '' };

test.each([
  ['its process stopped', { status: 'failed', error: interrupted }],
  ['its failure was not recorded', { status: 'failed', error: null }],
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

test('runs a turn again when its content was not kept', async () => {
  const { channelId, row } = await leaveUnsettled({
    action: 'agent',
    answer: stubCompletion({ content: 'lost' }),
  });
  const { generationPublicId } = row;
  const dropped = await db.File.destroy({
    where: { path: { [Op.like]: `%/${generationPublicId}%` } },
  });
  expect(dropped).toBeGreaterThan(0);

  await takeOver(row);

  await settledOutcomes({ channelId, events: 1 });
  expect(texts()).toEqual(['You said: Hi']);
});

describe('an attempt that loses its database', () => {
  const loseOnce = () => {
    return jest
      .spyOn(db.Conversation, 'findByPk')
      .mockRejectedValueOnce(new Error('the connection was lost'));
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('runs again, and answers once', async () => {
    const { channelId, write } = await flow.connect({ driver });
    loseOnce();

    await write({ text: 'Hi' });

    const outcomes = await settledOutcomes({ channelId, events: 1 });
    expect(outcomes[0].status).toBe('answered');
    expect(texts()).toEqual(['You said: Hi']);
  });

  test('sends the error line when it was the last', async () => {
    const { channelId, row } = await leaveUnsettled({
      action: 'agent',
      answer: stubCompletion({ content: 'lost' }),
    });
    await row.update({ generationPublicId: null });
    loseOnce();

    await db.QueueItem.create({
      queue: turnQueue.name,
      payload: { inbound_id: row.id },
      attempts: turnQueue.attempts - 1,
      failures: turnQueue.attempts - 1,
    });

    const outcomes = await settledOutcomes({ channelId, events: 1 });
    expect(outcomes[0]).toMatchObject({
      status: 'failed',
      code: 'INTERNAL_ERROR',
    });
    expect(texts()).toHaveLength(1);
    expect(flow.modelRequests).toEqual([]);
  });
});

test('runs once a continuation handed over twice', async () => {
  const { channelId, write } = await flow.connect({ driver });
  await write({ text: 'Hi' });
  await settledOutcomes({ channelId, events: 1 });
  const session = await sessionOf({ channelId });
  const first = await db.Generation.findOne({
    where: { sessionId: session.id as number },
    rejectOnEmpty: true,
  });
  const handOver = () => {
    return fireAgentContinuation({
      agentPublicId: first.agentPublicId,
      projectInternalId: session.projectId,
      sessionPublicId: session.publicId,
      initiatorGenerationId: first.publicId,
      notice: {
        text: 'It has completed',
        outcome: {
          generationId: first.publicId,
          result: { status: 'completed' },
        },
      },
      messageKey: 'continuation:twice',
      authority: parseWorkAuthority(first.authority),
      toolContext: readStoredToolContext({ approver: 'token' }),
    });
  };

  await handOver();
  await handOver();

  const outcomes = await settledOutcomes({ channelId, events: 2 });
  expect(outcomes).toHaveLength(2);
  expect(texts()).toEqual([
    'You said: Hi',
    'You said: A generation one of your calls started has settled. Its result follows.',
  ]);
});

test('drops the delivery of an answer erased meanwhile', async () => {
  const id = await enqueue({
    queue: deliveryQueue,
    payload: { delivery_id: 0 },
  });

  await pollUntil({
    read: () => {
      return db.QueueItem.count({ where: { queue: deliveryQueue.name } });
    },
    done: (left) => {
      return left === 0;
    },
  });

  expect(id).not.toBeNull();
  expect(texts()).toEqual([]);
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
