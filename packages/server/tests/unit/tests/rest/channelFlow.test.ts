import { db } from 'src/db';
import { postRefused } from 'src/lib/channelPost';

import {
  sessionOf,
  settledOutcomes,
} from '../../fixtures/channels/channelFlow';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import { KIND_DRIVERS } from '../../fixtures/channels/kindDrivers';
import { holdsThroughout, pollFor, pollUntil } from '../../fixtures/poll';
import { stubCompletion } from '../../fixtures/stubChatProvider';

// The hook a provider calls, and what the contact, the owner and the session
// see of it, for each kind.

let flow: Awaited<ReturnType<typeof startChannelFlow>>;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'chflow' });
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
});

describe.each(KIND_DRIVERS)('a $kind channel', (driver) => {
  const connect = (
    args: Omit<Parameters<typeof flow.connect>[0], 'driver'> = {}
  ) => {
    return flow.connect({ driver, ...args });
  };

  const posts = () => {
    return flow.posts(driver);
  };

  test('answers a message once, in a session named by channel and address', async () => {
    const { channelId, write } = await connect();

    expect((await write({ text: 'Hi' })).status).toBe(200);

    expect(await settledOutcomes({ channelId, events: 1 })).toEqual([
      {
        status: 'answered',
        reason: null,
        code: null,
        raw: null,
        turn: null,
        source: 'provider',
      },
    ]);
    expect(posts()).toEqual([{ person: '42', text: 'You said: Hi' }]);
    const session = await sessionOf({ channelId });
    expect(session.systemTags).toMatchObject({ channel: channelId });
    const [received] = flow.eventsOf('channels.message_received');
    expect(received.data).toMatchObject({
      id: channelId,
      surface: 'dm',
      address_id: session.systemTags.address,
      session_id: session.publicId,
    });
    expect(JSON.stringify(received.data)).not.toContain('Hi"');
  });

  test('starts nothing for a redelivered event', async () => {
    const { channelId, write } = await connect();
    await write({ text: 'Hi', id: 1 });
    await settledOutcomes({ channelId, events: 1 });

    expect((await write({ text: 'Hi', id: 1 })).status).toBe(200);

    await holdsThroughout({
      read: () => {
        return posts().length;
      },
      check: (count) => {
        expect(count).toBe(1);
      },
    });
    expect(flow.modelRequests).toHaveLength(1);
  });

  test('answers what arrives during a turn after it, consecutive messages of one author in one turn', async () => {
    const { channelId, write } = await connect();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    flow.answerWith(async ({ text }) => {
      if (text === 'one') await held;
      return stubCompletion({ content: `You said: ${text}` });
    });

    await write({ text: 'one' });
    await pollUntil({
      read: () => {
        return flow.modelRequests.length;
      },
      done: (count) => {
        return count === 1;
      },
    });
    await write({ text: 'two' });
    await write({ text: 'three' });
    // Both routed while the first turn runs.
    await pollUntil({
      read: () => {
        return flow.eventsOf('channels.message_received').length;
      },
      done: (count) => {
        return count === 3;
      },
    });
    expect(flow.modelRequests).toHaveLength(1);
    release();

    const outcomes = await settledOutcomes({ channelId, events: 3 });
    expect(
      outcomes.map(({ status }) => {
        return status;
      })
    ).toEqual(['answered', 'answered', 'answered']);
    expect(posts()).toEqual([
      { person: '42', text: 'You said: one' },
      { person: '42', text: 'You said: three' },
    ]);
    const [, second] = flow.modelRequests;
    expect(
      second.messages.filter(({ role }) => {
        return role === 'user';
      })
    ).toHaveLength(3);
  });

  test('sends the error line of a turn that fails, and what the owner set in its place', async () => {
    flow.answerWith(() => {
      return { error: 'not a completion' };
    });
    const neutral = await connect({ default: { language: 'pt-BR' } });
    const own = await connect({ default: { on_error_text: 'Call us.' } });

    await neutral.write({ text: 'Hi' });
    await own.write({ text: 'Hi', person: 43 });

    const [failed] = await settledOutcomes({
      channelId: neutral.channelId,
      events: 1,
    });
    await settledOutcomes({ channelId: own.channelId, events: 1 });
    expect(failed.status).toBe('failed');
    expect(posts()).toEqual(
      expect.arrayContaining([
        {
          person: '42',
          text: 'Este assistente não pode responder agora. Tente novamente mais tarde.',
        },
        { person: '43', text: 'Call us.' },
      ])
    );
  });

  test('announces a refused turn with its code, and sends the neutral line', async () => {
    const { channelId, write } = await connect({
      default: { on_error_text: 'Call us.' },
    });
    await flow.project.post('/api/v1/quotas', {
      project_id: flow.project.projectId,
      scope: 'agent',
      metric: 'tokens',
      window: 'calendar_month',
      limit: 1,
      scope_ref: (await db.Channel.findOne({ where: { publicId: channelId } }))
        ?.agentPublicId,
    });

    // The first turn uses the window up.
    await write({ text: 'Hi' });
    await settledOutcomes({ channelId, events: 1 });
    await write({ text: 'Hi again' });

    const [, refused] = await settledOutcomes({ channelId, events: 2 });
    expect(refused).toMatchObject({ status: 'failed', code: 'QUOTA_EXCEEDED' });
    expect(posts().slice(1)).toEqual([
      {
        person: '42',
        text: 'This assistant can’t reply right now. Please try again later.',
      },
    ]);
    expect(flow.eventsOf('channels.turn_refused')[0].data).toMatchObject({
      id: channelId,
      surface: 'dm',
      error: { code: 'QUOTA_EXCEEDED' },
    });
  });

  /** The event is published after the outcome settles, so it is waited for. */
  const deliveryFailed = (channelId: string) => {
    return pollFor({
      read: () => {
        return flow.eventsOf('channels.delivery_failed');
      },
      pick: (events) => {
        return events.find((event) => {
          return (event.data as { id?: unknown }).id === channelId;
        });
      },
    });
  };

  test('resends an answer the provider does not take, then announces it', async () => {
    const { channelId, write } = await connect();
    flow.kinds.refuse(driver.postMethod, () => {
      return postRefused({ status: 503 });
    });

    try {
      await write({ text: 'Hi' });
      const [answered] = await settledOutcomes({ channelId, events: 1 });
      expect(answered.status).toBe('answered');
    } finally {
      flow.kinds.allow(driver.postMethod);
    }

    expect(posts()).toHaveLength(4);
    const failed = await deliveryFailed(channelId);
    expect(failed.data).toMatchObject({
      id: channelId,
      surface: 'dm',
      attempts: 4,
      error: {
        code: 'CHANNEL_PROVIDER_UNAVAILABLE',
        meta: { provider_status: 503 },
      },
    });
    const [kept] = await db.ChannelDelivery.findAll({
      where: { status: 'failed' },
      order: [['id', 'DESC']],
    });
    expect(kept).toMatchObject({
      payload: null,
      error: { code: 'CHANNEL_PROVIDER_UNAVAILABLE' },
    });
  });

  test('does not resend an answer refused for good', async () => {
    const { channelId, write } = await connect();
    flow.kinds.refuse(driver.postMethod, () => {
      return postRefused({ status: 403 });
    });

    try {
      await write({ text: 'Hi' });
      await settledOutcomes({ channelId, events: 1 });
    } finally {
      flow.kinds.allow(driver.postMethod);
    }

    expect(posts()).toHaveLength(1);
    expect((await deliveryFailed(channelId)).data).toMatchObject({
      attempts: 1,
      error: { code: 'CHANNEL_POST_REJECTED' },
    });
  });

  test('sends a fixed text as often as `repeat` says, and nothing on silence', async () => {
    const once = await connect({
      default: {
        action: 'message',
        agent_id: null,
        text: 'Hello',
        repeat: 'once',
      },
    });
    const silent = await connect({
      default: { action: 'silence', agent_id: null },
    });

    await once.write({ text: 'a' });
    await settledOutcomes({ channelId: once.channelId, events: 1 });
    await once.write({ text: 'b' });
    await silent.write({ text: 'c' });

    const outcomes = await settledOutcomes({
      channelId: once.channelId,
      events: 2,
    });
    expect(
      outcomes.map(({ status, reason }) => {
        return [status, reason];
      })
    ).toEqual([
      ['answered', null],
      ['unanswered', 'repeat'],
    ]);
    expect(
      await settledOutcomes({ channelId: silent.channelId, events: 1 })
    ).toMatchObject([{ status: 'unanswered', reason: 'silence' }]);
    expect(posts()).toEqual([{ person: '42', text: 'Hello' }]);
    expect(flow.modelRequests).toHaveLength(0);
  });

  test('runs a one-shot and keeps no session of it', async () => {
    const { channelId, write } = await connect({
      default: { action: 'oneshot', config: driver.oneshotConfig },
    });

    await write({ text: 'Hi' });

    await settledOutcomes({ channelId, events: 1 });
    expect(posts()).toEqual([{ person: '42', text: 'You said: Hi' }]);
    const channel = await db.Channel.findOne({
      where: { publicId: channelId },
      rejectOnEmpty: true,
    });
    expect(
      await db.ChannelConversation.count({ where: { channelId: channel.id } })
    ).toBe(0);
    expect(flow.eventsOf('channels.message_received')[0].data).toMatchObject({
      session_id: null,
    });
  });

  test('replaces an expired session and keeps its actor', async () => {
    const { channelId, write } = await connect({
      body: { session_inactivity_ttl_seconds: 60 },
    });
    await write({ text: 'one' });
    await settledOutcomes({ channelId, events: 1 });
    const first = await sessionOf({ channelId });
    await first.update({
      lastActivityAt: new Date(Date.now() - 120_000),
      status: 'open',
    });

    await write({ text: 'two' });

    await settledOutcomes({ channelId, events: 2 });
    const second = await sessionOf({ channelId });
    expect(second.publicId).not.toBe(first.publicId);
    expect(second.actorId).toBe(first.actorId);
    expect(posts()).toHaveLength(2);
  });

  test('does not send the contact a turn an API caller starts on the session', async () => {
    const { channelId, write } = await connect();
    await write({ text: 'Hi' });
    await settledOutcomes({ channelId, events: 1 });
    const { publicId } = await sessionOf({ channelId });

    await flow.project.admin
      .post(`/api/v1/sessions/${publicId}/messages`)
      .send({ message: 'From the owner' });
    const generated = await flow.project.admin.post(
      `/api/v1/sessions/${publicId}/generate?wait=true`
    );

    expect(generated.status).toBe(200);
    await holdsThroughout({
      read: () => {
        return posts().length;
      },
      check: (count) => {
        expect(count).toBe(1);
      },
    });
  });
});
