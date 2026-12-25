import { db } from 'src/db';

import { approvalAnswer } from '../../fixtures/approvalDecisions';
import {
  repliedEvents,
  sendHook,
  sessionOf,
  settledOutcomes,
} from '../../fixtures/channels/channelFlow';
import { TELEGRAM_WEBHOOK_KEY } from '../../fixtures/channels/fixtureKinds';
import {
  type ModelRequest,
  startChannelFlow,
} from '../../fixtures/channels/flowSetup';
import {
  KIND_DRIVERS,
  type KindDriver,
  slackHeaders,
} from '../../fixtures/channels/kindDrivers';
import { telegramSecretToken } from '../../fixtures/channels/telegramChannel';
import { holdsThroughout, pollFor, pollUntil } from '../../fixtures/poll';
import { stubCompletion } from '../../fixtures/stubChatProvider';

// Whom a turn acts as, and the surfaces, media and later turns one kind alone
// can show: groups and topics are Telegram's, threads Slack's.

const driverOf = (kind: string): KindDriver => {
  const driver = KIND_DRIVERS.find((candidate) => {
    return candidate.kind === kind;
  });
  if (!driver) throw new Error(kind);
  return driver;
};
const telegram = driverOf('telegram');
const slack = driverOf('slack');

let flow: Awaited<ReturnType<typeof startChannelFlow>>;
let update = 5000;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'chturns' });
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
});

/** A documented Telegram update, its message's fields as given. */
const sendUpdate = (args: {
  account: number;
  channelId: string;
  message: Record<string, unknown>;
}) => {
  update += 1;
  return sendHook({
    path: `/hooks/channels/telegram/${args.channelId}`,
    headers: {
      'x-telegram-bot-api-secret-token': telegramSecretToken({
        webhookKey: TELEGRAM_WEBHOOK_KEY,
        botId: String(args.account),
      }),
    },
    body: JSON.stringify({
      update_id: update,
      message: { message_id: update, date: 1_700_000_000, ...args.message },
    }),
  });
};

const person = (id: number) => {
  return { id, is_bot: false, first_name: `Person ${id}` };
};
const GROUP = { id: -100, type: 'supergroup', title: 'Team' };
const MENTION = { entities: [{ type: 'mention' }] };

const statusesOf = async (args: { channelId: string; events: number }) => {
  return (await settledOutcomes(args)).map(({ status, reason, code }) => {
    return [status, reason ?? code];
  });
};

const calls = (args: { name: string; input?: Record<string, unknown> }) => {
  return stubCompletion({
    toolCalls: [
      {
        id: `call_${args.name}`,
        name: args.name,
        arguments: JSON.stringify(args.input ?? {}),
      },
    ],
  });
};

/** Whether the turn was answered by a tool already. */
const toolResultIn = (request: ModelRequest): string | null => {
  const last = request.messages.at(-1);
  return last?.role === 'tool' ? JSON.stringify(last.content) : null;
};

const createPolicy = (statement: object[]) => {
  return flow.project.post('/api/v1/policies', {
    name: `chturns-${(update += 1)}`,
    document: { statement },
  });
};

describe('whom a turn acts as', () => {
  const createReader = async () => {
    const toolId = await flow.project.post('/api/v1/tools', {
      project_id: flow.project.projectId,
      name: `reader-${(update += 1)}`,
      type: 'builtin',
      description: 'Reads a document',
      actions: ['get-document'],
    });
    return toolId;
  };

  /** Asks to read the document the message names, then says what came back. */
  const readsNamedDocument = () => {
    flow.answerWith(({ request, text }) => {
      const result = toolResultIn(request);
      if (result) return stubCompletion({ content: `read: ${result}` });
      const offered = (
        request as { tools?: Array<{ function: { name: string } }> }
      ).tools;
      const name = offered?.[0].function.name ?? '';
      return calls({ name, input: { document_id: text } });
    });
  };

  test('an agent that runs as its caller is refused every tool that asks a permission', async () => {
    const toolId = await createReader();
    const { channelId, write } = await flow.connect({
      driver: telegram,
      agent: { tool_bindings: [{ tool_id: toolId }] },
    });
    const documentId = await flow.project.post('/api/v1/documents', {
      project_id: flow.project.projectId,
      content: 'The notes of the owner',
    });
    readsNamedDocument();

    await write({ text: documentId });

    await settledOutcomes({ channelId, events: 1 });
    const [{ text }] = flow.posts(telegram);
    expect(text).toContain('FORBIDDEN');
    expect(JSON.stringify(flow.modelRequests)).not.toContain(
      'notes of the owner'
    );
  });

  test('an agent that runs as itself reads its author alone, in a shared group too', async () => {
    const toolId = await createReader();
    const own = await createPolicy([
      { effect: 'Allow', action: ['tools:CallTool'] },
      {
        effect: 'Allow',
        action: ['documents:GetDocument'],
        condition: {
          StringEquals: { 'iam:ResourceTag/owner': '${iam:ActorId}' },
        },
      },
    ]);
    const { account, channelId } = await flow.connect({
      driver: telegram,
      agent: {
        run_as: 'agent',
        policy_ids: [own],
        tool_bindings: [{ tool_id: toolId }],
      },
    });
    const say = (args: { from: number; text: string }) => {
      return sendUpdate({
        account,
        channelId,
        message: {
          from: person(args.from),
          chat: GROUP,
          text: args.text,
          ...MENTION,
        },
      });
    };
    await say({ from: 61, text: 'hi' });
    await say({ from: 62, text: 'hi' });
    await settledOutcomes({ channelId, events: 2 });
    const documentOf = async (id: number) => {
      const address = await db.Address.findOne({
        where: { identifier: `telegram:dm:${id}` },
        include: [{ model: db.Actor, as: 'actor' }],
        rejectOnEmpty: true,
      });
      return flow.project.post('/api/v1/documents', {
        project_id: flow.project.projectId,
        content: `The notes of ${id}`,
        tags: { owner: address.actor?.publicId },
      });
    };
    const [mine, theirs] = [await documentOf(61), await documentOf(62)];
    readsNamedDocument();
    flow.kinds.requests.length = 0;

    await say({ from: 61, text: mine });
    await settledOutcomes({ channelId, events: 3 });
    await say({ from: 61, text: theirs });
    await settledOutcomes({ channelId, events: 4 });

    const [read, refused] = flow.posts(telegram);
    expect(read.text).toContain('The notes of 61');
    expect(refused.text).not.toContain('The notes of 62');
    expect(refused.text).toContain('FORBIDDEN');
  });

  test('an agent the channel stops naming is refused, and the next one opens a dialogue of its own', async () => {
    const { agentId, channelId, write } = await flow.connect({
      driver: telegram,
    });
    await write({ text: 'one' });
    await settledOutcomes({ channelId, events: 1 });
    const next = await flow.createModelAgent();
    const moved = await flow.project.admin
      .patch(`/api/v1/channels/${channelId}`)
      .send({ default: { action: 'agent', agent_id: next } });
    expect(moved.status).toBe(200);

    await write({ text: 'two' });
    await settledOutcomes({ channelId, events: 2 });

    expect(
      flow.modelRequests[1].messages.map(({ role }) => {
        return role;
      })
    ).toEqual(['system', 'user']);
    const sessions = await flow.project.admin.get(
      `/api/v1/sessions?project_id=${flow.project.projectId}&system_tags=channel:${channelId}`
    );
    expect(
      sessions.body.data
        .map((session: { agent_id: string }) => {
          return session.agent_id;
        })
        .sort()
    ).toEqual([agentId, next].sort());
  });
});

describe('a place several people write in', () => {
  test('is one session with an actor of its own, and names each author', async () => {
    const { account, channelId } = await flow.connect({ driver: telegram });
    for (const id of [71, 72]) {
      await sendUpdate({
        account,
        channelId,
        message: { from: person(id), chat: GROUP, text: 'hi', ...MENTION },
      });
      await settledOutcomes({ channelId, events: id - 70 });
    }

    const session = await sessionOf({ channelId });
    const messages = await db.ConversationMessage.findAll({
      where: { conversationId: session.conversationId, role: 'user' },
      include: [{ model: db.Actor, as: 'actor' }],
      order: [['position', 'ASC']],
    });
    const authors = messages.map(({ actor }) => {
      return actor?.name;
    });
    expect(authors).toEqual(['Person 71', 'Person 72']);
    expect(
      messages.map(({ actorId }) => {
        return actorId;
      })
    ).not.toContain(session.actorId);
  });

  test('leaves alone a message that is not for the bot', async () => {
    const { account, channelId } = await flow.connect({ driver: telegram });

    await sendUpdate({
      account,
      channelId,
      message: { from: person(73), chat: GROUP, text: 'lunch?' },
    });

    expect(await statusesOf({ channelId, events: 1 })).toEqual([
      ['unanswered', 'not_addressed'],
    ]);
    expect(flow.posts(telegram)).toEqual([]);
  });

  test('keeps its dialogue when the provider renames it', async () => {
    const { account, channelId } = await flow.connect({ driver: telegram });
    const say = (chat: object) => {
      return sendUpdate({
        account,
        channelId,
        message: { from: person(74), chat, text: 'hi', ...MENTION },
      });
    };
    await say({ id: -200, type: 'group' });
    await settledOutcomes({ channelId, events: 1 });
    await sendUpdate({
      account,
      channelId,
      message: {
        chat: { id: -200, type: 'group' },
        migrate_to_chat_id: -1200,
      },
    });
    await settledOutcomes({ channelId, events: 2 });

    await say({ id: -1200, type: 'supergroup' });

    expect(await statusesOf({ channelId, events: 3 })).toEqual([
      ['answered', null],
      ['unanswered', 'place_moved'],
      ['answered', null],
    ]);
    const channel = await db.Channel.findOne({
      where: { publicId: channelId },
      rejectOnEmpty: true,
    });
    expect(
      await db.ChannelConversation.count({ where: { channelId: channel.id } })
    ).toBe(1);
  });
});

describe('a surface that answers in threads', () => {
  const slackEvent = (args: {
    account: number;
    id: string;
    event: Record<string, unknown>;
  }) => {
    const body = JSON.stringify({
      type: 'event_callback',
      team_id: `T${args.account}`,
      event_id: args.id,
      event: {
        type: 'app_mention',
        channel: 'C1',
        user: 'U1',
        text: 'hi',
        ...args.event,
      },
    });
    return sendHook({
      path: '/hooks/channels/slack',
      headers: slackHeaders(body),
      body,
    });
  };

  test('opens one per message, each a dialogue of its own, and answers a message two events report once', async () => {
    const { account, channelId } = await flow.connect({ driver: slack });
    await slackEvent({ account, id: 'EvA', event: { ts: '1.1' } });
    await slackEvent({ account, id: 'EvB', event: { ts: '1.1' } });
    await slackEvent({ account, id: 'EvC', event: { ts: '2.1' } });

    const outcomes = await statusesOf({ channelId, events: 3 });

    expect(outcomes).toEqual([
      ['answered', null],
      ['unanswered', 'duplicate'],
      ['answered', null],
    ]);
    const threads = flow.kinds.requests
      .filter(({ method }) => {
        return method === 'chat.postMessage';
      })
      .map(({ payload }) => {
        return Reflect.get(payload, 'thread_ts');
      });
    expect(threads.sort()).toEqual(['1.1', '2.1']);
    const sessions = await db.Session.findAll({
      include: [
        {
          model: db.Actor,
          as: 'actor',
        },
      ],
    });
    const own = sessions.filter(({ systemTags }) => {
      return systemTags.channel === channelId;
    });
    expect(
      new Set(
        own.map(({ actorId }) => {
          return actorId;
        })
      ).size
    ).toBe(2);
  });

  test('reacts to a one-shot that called a tool, as the kind reads its own config', async () => {
    const toolId = await flow.project.post('/api/v1/tools', {
      project_id: flow.project.projectId,
      name: 'lists',
      type: 'builtin',
      description: 'Lists tools',
      actions: ['list-tools'],
    });
    const { channelId, write } = await flow.connect({
      driver: slack,
      agent: { tool_bindings: [{ tool_id: toolId }] },
      default: {
        action: 'oneshot',
        config: { slack: { reaction: 'white_check_mark' } },
      },
    });
    flow.answerWith(({ request }) => {
      if (toolResultIn(request)) return stubCompletion({ content: 'Done' });
      const offered = (
        request as { tools?: Array<{ function: { name: string } }> }
      ).tools;
      return calls({ name: offered?.[0].function.name ?? '' });
    });

    await write({ text: 'file it' });

    await settledOutcomes({ channelId, events: 1 });
    const provider = flow.kinds.requests.filter(({ method }) => {
      return method !== 'auth.test';
    });
    expect(provider).toEqual([
      {
        method: 'reactions.add',
        payload: expect.objectContaining({ name: 'white_check_mark' }),
      },
    ]);
  });
});

describe('media', () => {
  const photo = (args: { account: number; channelId: string }) => {
    return sendUpdate({
      ...args,
      message: {
        from: person(81),
        chat: { id: 81, type: 'private' },
        caption: 'what is it?',
        photo: [{ file_id: 'large' }],
      },
    });
  };

  test('that no rule of the project reads is met with the unreadable line', async () => {
    const connected = await flow.connect({
      driver: telegram,
      default: { language: 'es' },
    });

    await photo(connected);

    expect(
      await statusesOf({ channelId: connected.channelId, events: 1 })
    ).toEqual([['answered', 'unreadable_media']]);
    expect(flow.posts(telegram)[0].text).toContain('texto');
    expect(flow.modelRequests).toEqual([]);
  });

  test('reaches the turn as text, and is deleted', async () => {
    const converter = await flow.createModelAgent();
    await flow.project.post('/api/v1/ingestion-rules', {
      project_id: flow.project.projectId,
      content_type_glob: 'image/*',
      agent_id: converter,
      policy_ids: [
        await createPolicy([
          { effect: 'Allow', action: ['agents:CreateAgentGeneration'] },
        ]),
      ],
    });
    const connected = await flow.connect({ driver: telegram });
    flow.answerWith(({ request, text }) => {
      const converting = JSON.stringify(request.messages).includes(
        'Extract all text'
      );
      return stubCompletion({
        content: converting ? 'a cat on a mat' : `You said: ${text}`,
      });
    });

    await photo(connected);

    await settledOutcomes({ channelId: connected.channelId, events: 1 });
    expect(flow.posts(telegram)[0].text).toBe(
      'You said: [Image, as read]\na cat on a mat\n\nCaption: what is it?'
    );
    expect(await db.File.count({ where: { contentType: 'image/jpeg' } })).toBe(
      0
    );
  });
});

describe('a turn that waits on someone', () => {
  const gatedAgent = async () => {
    const guardrailId = await flow.project.post('/api/v1/guardrails', {
      project_id: flow.project.projectId,
      name: `sign-off-${(update += 1)}`,
      document: { class: 'require_decision' },
    });
    const toolId = await flow.project.post('/api/v1/tools', {
      project_id: flow.project.projectId,
      name: 'refund_order',
      type: 'http',
      description: 'Refunds an order.',
      parameters: { type: 'object', properties: {} },
      execute: { url: 'https://example.com/refunds', method: 'POST' },
      guardrail_ids: [guardrailId],
    });
    flow.answerWith(({ request, text }) => {
      if (text.startsWith('Approval decision')) {
        return stubCompletion({ content: 'The refund was declined.' });
      }
      return toolResultIn(request)
        ? stubCompletion({ content: 'Waiting for sign-off.' })
        : calls({
            name: 'refund_order',
            input: { approval_reasoning: 'asked' },
          });
    });
    return {
      run_as: 'agent',
      policy_ids: [
        await createPolicy([{ effect: 'Allow', action: ['tools:CallTool'] }]),
      ],
      tool_bindings: [{ tool_id: toolId }],
      max_steps: 3,
    };
  };

  const reject = async () => {
    const pending = await flow.project.admin
      .get('/api/v1/decisions')
      .query({ project_id: flow.project.projectId, status: 'pending' });
    expect(pending.body.data).toHaveLength(1);
    const answered = await flow.project.admin
      .post(`/api/v1/decisions/${pending.body.data[0].id}/answer`)
      .send(approvalAnswer({ approved: false, reason: 'over the limit' }));
    expect(answered.status).toBe(200);
  };

  test('delivers what the approval leads to', async () => {
    const { channelId, write } = await flow.connect({
      driver: telegram,
      agent: await gatedAgent(),
    });
    await write({ text: 'Refund it' });
    await settledOutcomes({ channelId, events: 1 });

    await reject();

    const outcomes = await settledOutcomes({ channelId, events: 2 });
    expect(outcomes[1]).toMatchObject({
      source: 'continuation',
      status: 'answered',
    });
    expect(flow.posts(telegram)).toEqual([
      { person: '42', text: 'Waiting for sign-off.' },
      { person: '42', text: 'The refund was declined.' },
    ]);
  });

  test.each([
    ['its answer', 'The refund was declined.'],
    ['its error line', null],
  ])(
    'replies with %s to the message the approval continues, not a later one',
    async (_case, continued) => {
      const { channelId, write } = await flow.connect({
        driver: telegram,
        agent: await gatedAgent(),
      });
      await write({ text: 'Refund it' });
      await settledOutcomes({ channelId, events: 1 });
      flow.answerWith(({ text }) => {
        if (!text.startsWith('Approval decision')) {
          return stubCompletion({ content: 'Hello again.' });
        }
        return continued === null
          ? { error: 'not a completion' }
          : stubCompletion({ content: continued });
      });
      await write({ text: 'Hi' });
      await settledOutcomes({ channelId, events: 2 });

      await reject();

      await settledOutcomes({ channelId, events: 3 });
      expect(await repliedEvents(channelId)).toEqual([0, 1, 0]);
    }
  );

  test('announces a refused continuation with the message it continues, not a later one', async () => {
    const { channelId, write } = await flow.connect({
      driver: telegram,
      agent: await gatedAgent(),
    });
    await write({ text: 'Refund it' });
    await settledOutcomes({ channelId, events: 1 });
    flow.answerWith(() => {
      return stubCompletion({ content: 'Hello again.' });
    });
    await write({ text: 'Hi' });
    await settledOutcomes({ channelId, events: 2 });
    const channel = await db.Channel.findOne({
      where: { publicId: channelId },
      rejectOnEmpty: true,
    });
    await flow.project.post('/api/v1/quotas', {
      project_id: flow.project.projectId,
      scope: 'agent',
      metric: 'tokens',
      window: 'calendar_month',
      limit: 1,
      scope_ref: channel.agentPublicId,
    });

    await reject();

    const outcomes = await settledOutcomes({ channelId, events: 3 });
    expect(outcomes[2]).toMatchObject({
      source: 'continuation',
      status: 'failed',
      code: 'QUOTA_EXCEEDED',
    });
    const [continued] = await db.ChannelInbound.findAll({
      where: { channelId: channel.id as number },
      order: [['id', 'ASC']],
    });
    expect((await flow.eventOf('channels.turn_refused')).data).toMatchObject({
      message_id: continued.messageId,
      error: { code: 'QUOTA_EXCEEDED' },
    });
  });

  test('delivers what the approval leads to after the session was replaced', async () => {
    const { channelId, write } = await flow.connect({
      driver: telegram,
      agent: await gatedAgent(),
      body: { session_inactivity_ttl_seconds: 60 },
    });
    await write({ text: 'Refund it' });
    await settledOutcomes({ channelId, events: 1 });
    const first = await sessionOf({ channelId });
    await first.update({ lastActivityAt: new Date(Date.now() - 120_000) });
    flow.answerWith(({ text }) => {
      return stubCompletion({
        content: text.startsWith('Approval decision')
          ? 'The refund was declined.'
          : 'Hello again.',
      });
    });
    await write({ text: 'Hi' });
    await settledOutcomes({ channelId, events: 2 });

    await reject();

    const outcomes = await settledOutcomes({ channelId, events: 3 });
    expect(outcomes[2]).toMatchObject({
      source: 'continuation',
      status: 'answered',
    });
    expect((await sessionOf({ channelId })).publicId).not.toBe(first.publicId);
    expect(flow.posts(telegram).at(-1)?.text).toBe('The refund was declined.');
  });

  test('does not deliver what the approval of an API caller’s turn leads to', async () => {
    const agent = await gatedAgent();
    const { channelId, write } = await flow.connect({
      driver: telegram,
      agent,
    });
    flow.answerWith(() => {
      return stubCompletion({ content: 'Hello' });
    });
    await write({ text: 'Hi' });
    await settledOutcomes({ channelId, events: 1 });
    await gatedAgent();
    const { publicId } = await sessionOf({ channelId });
    await flow.project.admin
      .post(`/api/v1/sessions/${publicId}/messages`)
      .send({ message: 'Refund it' });
    await flow.project.admin.post(
      `/api/v1/sessions/${publicId}/generate?wait=true`
    );

    await reject();

    await pollUntil({
      read: async () => {
        const messages = await flow.project.admin.get(
          `/api/v1/sessions/${publicId}/messages`
        );
        return JSON.stringify(messages.body);
      },
      done: (body) => {
        return body.includes('The refund was declined.');
      },
    });
    await holdsThroughout({
      read: () => {
        return flow.posts(telegram).length;
      },
      check: (count) => {
        expect(count).toBe(1);
      },
    });
  });

  const clientAgent = async () => {
    const toolId = await flow.project.post('/api/v1/tools', {
      project_id: flow.project.projectId,
      name: 'ask_client',
      type: 'client',
      description: 'Asks the client',
      parameters: { type: 'object', properties: {} },
    });
    flow.answerWith(({ request }) => {
      const result = toolResultIn(request);
      return result
        ? stubCompletion({ content: `Client says ${result}` })
        : calls({ name: 'ask_client' });
    });
    return {
      run_as: 'agent',
      policy_ids: [
        await createPolicy([{ effect: 'Allow', action: ['tools:CallTool'] }]),
      ],
      tool_bindings: [{ tool_id: toolId }],
    };
  };

  test('delivers the answer a client’s tool outputs complete', async () => {
    const { channelId, write } = await flow.connect({
      driver: telegram,
      agent: await clientAgent(),
    });
    await write({ text: 'Ask' });
    const session = await sessionOf({ channelId });
    const paused = await pollFor({
      read: () => {
        return db.Generation.findOne({
          where: { sessionId: session.id, status: 'requires_action' },
        });
      },
      pick: (row) => {
        return row ?? undefined;
      },
    });

    const submitted = await flow.project.admin
      .post(`/api/v1/sessions/${session.publicId}/tool-outputs`)
      .send({
        generation_id: paused.publicId,
        tool_outputs: [{ tool_call_id: 'call_ask_client', output: 'yes' }],
      });

    expect(submitted.status).toBe(200);
    expect(await statusesOf({ channelId, events: 1 })).toEqual([
      ['answered', null],
    ]);
    expect(flow.posts(telegram)[0].text).toContain('Client says');
  });

  test('tells the contact once no client answers in time', async () => {
    process.env.CHANNEL_PAUSED_TURN_TIMEOUT_MS = '1';
    try {
      const { channelId, write } = await flow.connect({
        driver: telegram,
        agent: await clientAgent(),
      });

      await write({ text: 'Ask' });

      expect(await statusesOf({ channelId, events: 1 })).toEqual([
        ['failed', 'CHANNEL_TURN_UNANSWERED'],
      ]);
      expect(flow.posts(telegram)[0].text).toContain('can’t reply right now');
    } finally {
      delete process.env.CHANNEL_PAUSED_TURN_TIMEOUT_MS;
    }
  });
});

describe('POST /hooks/channels/{kind}', () => {
  test('answers the provider’s check and refuses what it did not sign', async () => {
    const body = JSON.stringify({ type: 'url_verification', challenge: 'abc' });
    const request = {
      path: '/hooks/channels/slack',
      headers: slackHeaders(body),
      body,
    };

    const checked = await sendHook(request);
    const forged = await sendHook({ ...request, headers: {} });

    expect([checked.status, checked.text]).toEqual([200, 'abc']);
    expect(forged.status).toBe(401);
  });

  test('is `404` for a kind or a channel there is not, and on the wrong URL', async () => {
    const paths = [
      '/hooks/channels/pigeon',
      '/hooks/channels/telegram',
      '/hooks/channels/telegram/chan_none000000000000',
    ];
    for (const path of paths) {
      const answered = await sendHook({ path, headers: {}, body: '{}' });
      expect(answered.status).toBe(404);
    }
  });

  test('drops the messages of a disabled channel', async () => {
    const { channelId, write } = await flow.connect({
      driver: slack,
      body: { active: false },
    });

    expect((await write({ text: 'Hi' })).status).toBe(200);

    const channel = await db.Channel.findOne({
      where: { publicId: channelId },
      rejectOnEmpty: true,
    });
    expect(
      await db.ChannelInbound.count({ where: { channelId: channel.id } })
    ).toBe(0);
  });
});
