import { connectDiscord, postedTo } from '../../fixtures/channels/discordFlow';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import { stubCompletion } from '../../fixtures/stubChatProvider';

// How a `oneshot` answers on Discord, and what its tools are told.

let flow: Awaited<ReturnType<typeof startChannelFlow>>;
let toolId: string;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'discordoneshot' });
  ({ toolId } = flow.project);
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
  flow.discord.requests.length = 0;
});

/** A turn that calls the agent's tool, and then says `text`. */
const actThenSay = (text: string) => {
  flow.answerWith(({ request }) => {
    const acted = request.messages.some(({ role }) => {
      return role === 'tool';
    });
    return acted
      ? stubCompletion({ content: text })
      : stubCompletion({
          content: '',
          toolCalls: [{ id: 'call_1', name: 'list-tools', arguments: '{}' }],
        });
  });
};

const connect = async (config: Record<string, unknown> = {}) => {
  return connectDiscord({
    flow,
    default: { action: 'oneshot', config: { discord: config } },
  });
};

const reactions = () => {
  return flow.discord.requestsTo('PUT', /\/reactions\//).map(({ path }) => {
    return path;
  });
};

const threads = () => {
  return flow.discord.requestsTo('POST', /\/threads$/);
};

describe('a mention a oneshot answers', () => {
  test('reacts to nothing when the run called no tool', async () => {
    const discord = await connect();
    discord.inServer(discord.naming('registra'));

    expect(await discord.ends(1)).toEqual([['unanswered', 'empty_answer']]);
    expect([reactions(), threads(), postedTo(flow)]).toEqual([[], [], []]);
  });

  test('says nothing when told to', async () => {
    const discord = await connect({ reply: 'none' });
    discord.inServer(discord.naming('registra'));

    expect(await discord.ends(1)).toEqual([['unanswered', 'no_reply']]);
    expect([reactions(), threads(), postedTo(flow)]).toEqual([[], [], []]);
  });

  test('`mention` answers beside the message, whose author alone is notified', async () => {
    const discord = await connect({ reply: 'mention' });
    flow.answerWith(() => {
      return stubCompletion({ content: 'Pronto @everyone <@43>' });
    });
    const asked = discord.inServer(discord.naming('registra'));
    await discord.ends(1);

    expect(threads()).toEqual([]);
    expect(postedTo(flow)).toEqual([
      {
        channel: asked.channel_id,
        content: '<@42> Pronto @everyone <@43>',
        mentions: { parse: [], users: ['42'] },
      },
    ]);
  });

  test('notifies the author once in an answer of several messages', async () => {
    const discord = await connect({ reply: 'mention' });
    flow.answerWith(() => {
      return stubCompletion({ content: 'word '.repeat(700).trim() });
    });
    discord.inServer(discord.naming('registra'));
    await discord.ends(1);

    const posted = postedTo(flow);
    expect(
      posted.map(({ content }) => {
        return content.startsWith('<@42> ');
      })
    ).toEqual([true, false]);
    for (const { content } of posted) {
      expect(content.length).toBeLessThanOrEqual(2000);
    }
  });

  test('`mention` answers in the thread it was asked in, and notifies there too', async () => {
    const discord = await connect({ reply: 'mention' });
    const thread = '880001';
    flow.discord.world.channels.set(thread, {
      id: thread,
      type: 11,
      parent_id: '880000',
    });
    discord.inServer({ channel_id: thread, ...discord.naming('registra') });
    await discord.ends(1);

    expect(postedTo(flow)).toEqual([
      {
        channel: thread,
        content: '<@42> You said: registra',
        mentions: { parse: [], users: ['42'] },
      },
    ]);
  });

  test.each([
    ['a text channel', null],
    ['a thread', '880003'],
  ])('`thread` answers in a thread, asked in %s', async (_, thread) => {
    const discord = await connect({ reply: 'thread' });
    if (thread) {
      flow.discord.world.channels.set(thread, {
        id: thread,
        type: 11,
        parent_id: '880002',
      });
    }
    const asked = discord.inServer({
      ...(thread && { channel_id: thread }),
      ...discord.naming('registra'),
    });
    await discord.ends(1);

    expect(threads()).toHaveLength(thread ? 0 : 1);
    expect(postedTo(flow)).toEqual([
      {
        channel: thread ?? asked.id,
        content: 'You said: registra',
        mentions: { parse: [] },
      },
    ]);
  });

  test('`react_or_mention` answers when the agent writes a line', async () => {
    const discord = await connect({ reply: 'react_or_mention' });
    discord.inServer(discord.naming('registra'));
    await discord.ends(1);

    expect(postedTo(flow)).toMatchObject([
      { content: '<@42> You said: registra' },
    ]);
    expect(reactions()).toEqual([]);
  });

  test('is needed again in a thread, where an agent’s dialogue needs none', async () => {
    const discord = await connect({ reply: 'mention' });
    const thread = '880005';
    flow.discord.world.channels.set(thread, {
      id: thread,
      type: 11,
      parent_id: '880004',
    });
    discord.inServer({ channel_id: thread, content: 'e isso?' });

    expect(await discord.ends(1)).toEqual([['unanswered', 'not_addressed']]);
  });
});

describe('a run that called a tool', () => {
  const connectActing = async (config: object) => {
    const { testGrant } = await import('../../fixtures/bootstrap');
    return connectDiscord({
      flow,
      default: { action: 'oneshot', config: { discord: config } },
      agent: {
        run_as: 'agent',
        policy_ids: await testGrant({ token: flow.project.adminToken }),
        tool_bindings: [{ tool_id: toolId }],
      },
    });
  };

  test.each([
    ['✅', {}],
    ['🎫', { reaction: '🎫' }],
    ['✅', { reply: 'react_or_mention' }],
  ])('is marked %s, configured %j', async (emoji, config: object) => {
    actThenSay('reply' in config ? '' : 'Filed.');
    const discord = await connectActing(config);
    const asked = discord.inServer(discord.naming('registra'));

    expect(await discord.ends(1)).toEqual([['answered', null]]);
    expect(reactions()).toEqual([
      `/channels/${asked.channel_id}/messages/${asked.id}/reactions/${emoji}/@me`,
    ]);
    expect(postedTo(flow)).toEqual([]);
  });
});

describe('the author’s id', () => {
  const contextOf = async (args: {
    config: Record<string, unknown>;
    direct: boolean;
  }) => {
    const { db } = await import('src/db');
    const discord = await connect({ reply: 'none', ...args.config });
    let stored: object | null = null;
    flow.answerWith(async () => {
      const row = await db.ChannelInbound.findOne({
        where: { status: 'pending' },
        order: [['id', 'DESC']],
      });
      stored = row?.turn ?? null;
      return stubCompletion({ content: 'ok' });
    });
    if (args.direct) discord.direct();
    else discord.inServer(discord.naming('registra'));
    await discord.ends(1);
    return { stored, credential: `${discord.application}.secret` };
  };

  test.each([true, false])(
    'is pinned on the run’s tool calls when asked for, direct %s',
    async (direct) => {
      const { credential, stored } = await contextOf({
        config: { forward_user_id: true },
        direct,
      });

      expect(stored).toMatchObject({ toolContext: { discord_user_id: '42' } });
      expect(JSON.stringify(stored)).not.toContain(credential);
    }
  );

  test('is not by default', async () => {
    const { stored } = await contextOf({ config: {}, direct: true });

    expect(stored).toMatchObject({ toolContext: null });
  });
});
