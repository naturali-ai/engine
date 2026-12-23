import { db } from 'src/db';

import { sessionOf } from '../../fixtures/channels/channelFlow';
import {
  connectDiscord,
  GUILD,
  nextId,
  postedTo,
} from '../../fixtures/channels/discordFlow';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import { holdsThroughout, pollUntil } from '../../fixtures/poll';

// What a person writes a Discord bot, from Discord's gateway to its REST API.

let flow: Awaited<ReturnType<typeof startChannelFlow>>;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'discord' });
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
  flow.discord.requests.length = 0;
});

const NOBODY = { parse: [] };

const threadsOpened = () => {
  return flow.discord.requestsTo('POST', /\/threads$/);
};

const prompts = () => {
  return flow.modelRequests.map(({ messages }) => {
    return String(messages.at(-1)?.content);
  });
};

const conversationsOf = async (channelId: string) => {
  const channel = await db.Channel.findOne({
    where: { publicId: channelId },
    rejectOnEmpty: true,
  });
  return db.ChannelConversation.findAll({
    where: { channelId: channel.id as number },
    include: [
      { model: db.Address, as: 'address' },
      { model: db.Session, as: 'session' },
    ],
    order: [['id', 'ASC']],
  });
};

/** Nothing said reached the channel: the bot has read on past it. */
const expectUnheard = async (channelId: string) => {
  await holdsThroughout({
    read: async () => {
      return (await conversationsOf(channelId)).length + postedTo(flow).length;
    },
    check: (seen) => {
      expect(seen).toBe(0);
    },
  });
  expect(flow.modelRequests).toEqual([]);
};

describe('a direct message', () => {
  test('is answered in place, in the conversation of who wrote it', async () => {
    const discord = await connectDiscord({ flow });
    discord.direct({
      author: { id: '4201', username: 'ana', global_name: 'Ana' },
      content: 'olá <@7> e <@8>',
      mentions: [{ id: '7', username: 'ennio' }],
    });

    expect(await discord.ends(1)).toEqual([['answered', null]]);
    expect(postedTo(flow)).toEqual([
      {
        channel: '9004201',
        content: 'You said: olá @ennio e <@8>',
        mentions: NOBODY,
      },
    ]);
    const [conversation] = await conversationsOf(discord.channelId);
    expect(conversation.address).toMatchObject({
      identifier: 'discord:dm:4201',
      displayName: 'Ana',
    });
    expect(conversation.thread).toBe('');
  });

  test('goes on in the session of the one before it', async () => {
    const discord = await connectDiscord({ flow });
    discord.direct({ author: { id: '4202' }, content: 'one' });
    await discord.ends(1);
    discord.direct({ author: { id: '4202' }, content: 'two' });
    await discord.ends(2);

    expect(await conversationsOf(discord.channelId)).toHaveLength(1);
    expect(JSON.stringify(flow.modelRequests[1].messages)).toContain(
      'You said: one'
    );
  });

  test('opens the channel of a person whose own is not known', async () => {
    const discord = await connectDiscord({ flow });
    discord.direct({ author: { id: '4203' } });
    await discord.ends(1);
    const channel = await db.Channel.findOne({
      where: { publicId: discord.channelId },
      rejectOnEmpty: true,
    });
    const { channelDefinition } = await import('src/lib/channelRegistry');
    const { connectedChannel } = await import('src/lib/channelRecords');
    const [dm] = channelDefinition('discord').surfaces;

    // Another process, which read none of the person's messages.
    const [request] = await dm.prepare({
      channel: { ...connectedChannel(channel), id: 'chan_elsewhere' },
      target: { place: '4203', thread: '' },
      text: 'hi',
      part: 0,
      answers: null,
    });

    expect(request).toMatchObject({ channel_id: '9004203' });
    expect(
      flow.discord.requestsTo('POST', /^\/users\/@me\/channels$/)
    ).toMatchObject([{ body: { recipient_id: '4203' } }]);
  });

  test('is split where it is longer than Discord takes', async () => {
    const discord = await connectDiscord({ flow });
    discord.direct({ content: 'word '.repeat(700).trim() });
    await discord.ends(1);

    const posted = postedTo(flow);
    expect(posted).toHaveLength(2);
    for (const { content } of posted) {
      expect(content.length).toBeLessThanOrEqual(2000);
    }
  });

  test.each([
    ['with the mode off', { modes: { dms: false, mention_threads: true } }, {}],
    ['from a bot', {}, { author: { id: '1', bot: true } }],
    ['from a webhook', {}, { webhook_id: '1' }],
    ['a system writes', {}, { type: 7 }],
    ['with neither text nor file', {}, { content: '' }],
  ])('%s is not read', async (_, connection, message) => {
    const discord = await connectDiscord({ flow, ...connection });
    discord.direct(message);

    await expectUnheard(discord.channelId);
  });

  test('is not answered once the channel is disabled', async () => {
    const discord = await connectDiscord({ flow });
    await pollUntil({
      read: () => {
        return flow.discord.socketOf(discord.application);
      },
      done: (socket) => {
        return socket !== null;
      },
    });
    await flow.project.admin
      .patch(`/api/v1/channels/${discord.channelId}`)
      .send({ active: false });
    discord.direct();

    await expectUnheard(discord.channelId);
  });
});

describe('a mention in a server', () => {
  test('opens a thread, and is answered in it', async () => {
    const discord = await connectDiscord({ flow });
    const asked = discord.inServer(discord.naming('como faço deploy?'));

    expect(await discord.ends(1)).toEqual([['answered', null]]);
    expect(threadsOpened()).toEqual([
      {
        method: 'POST',
        path: `/channels/${asked.channel_id}/messages/${asked.id}/threads`,
        body: { name: 'como faço deploy?', auto_archive_duration: 1440 },
      },
    ]);
    expect(postedTo(flow)).toEqual([
      {
        channel: asked.id,
        content: 'You said: como faço deploy?',
        mentions: NOBODY,
      },
    ]);
    const [conversation] = await conversationsOf(discord.channelId);
    expect(conversation.thread).toBe(asked.id);
    expect(conversation.address.identifier).toBe(
      `discord:channel:${asked.channel_id}`
    );
  });

  test('is followed in its thread without another, each author named', async () => {
    const discord = await connectDiscord({ flow });
    const asked = discord.inServer(discord.naming('primeira'));
    // Written the moment the thread is there, before its opening is recorded.
    await pollUntil({
      read: threadsOpened,
      done: (opened) => {
        return opened.length === 1;
      },
    });
    discord.inServer({
      channel_id: asked.id,
      author: { id: '43', username: 'bia' },
      member: { nick: 'Bia' },
      content: 'e depois?',
    });

    expect(await discord.ends(2)).toEqual([
      ['answered', null],
      ['answered', null],
    ]);
    const conversations = await conversationsOf(discord.channelId);
    expect(conversations).toHaveLength(1);
    // Each speaks as the actor of their own direct messages.
    for (const person of ['42', '43']) {
      const own = await db.Address.findOne({
        where: { identifier: `discord:dm:${person}` },
        rejectOnEmpty: true,
      });
      expect(own.actorId).not.toBeNull();
      expect(own.actorId).not.toBe(conversations[0].actorId);
    }
    expect(prompts()[1]).toContain('e depois?');
  });

  test('two threads of one text channel are two conversations of two actors', async () => {
    const discord = await connectDiscord({ flow });
    const place = nextId();
    discord.inServer({ channel_id: place, ...discord.naming('a') });
    discord.inServer({ channel_id: place, ...discord.naming('b') });
    await discord.ends(2);

    const [first, second] = await conversationsOf(discord.channelId);
    expect(first.addressId).toBe(second.addressId);
    expect(first.thread).not.toBe(second.thread);
    expect(first.sessionId).not.toBe(second.sessionId);
    expect(first.actorId).not.toBeNull();
    expect(first.actorId).not.toBe(second.actorId);
  });

  test('inside a thread the channel does not own is answered there, of the text channel it is in', async () => {
    const discord = await connectDiscord({ flow });
    const [thread, parent] = [nextId(), nextId()];
    flow.discord.world.channels.set(thread, {
      id: thread,
      type: 11,
      parent_id: parent,
    });
    discord.inServer({ channel_id: thread, ...discord.naming('oi') });

    expect(await discord.ends(1)).toEqual([['answered', null]]);
    expect(threadsOpened()).toEqual([]);
    expect(postedTo(flow)).toMatchObject([{ channel: thread }]);
    const [conversation] = await conversationsOf(discord.channelId);
    expect(conversation.thread).toBe(thread);
    expect(conversation.address.identifier).toBe(`discord:channel:${parent}`);
  });

  test('is read when Discord cannot say where it was written at first', async () => {
    const discord = await connectDiscord({ flow });
    const place = nextId();
    let asked = 0;
    flow.discord.overrides.set(`GET /channels/${place}`, () => {
      asked += 1;
      if (asked === 1) return { status: 503, body: {} };
      return { status: 200, body: { id: place, type: 0 } };
    });
    discord.inServer({ channel_id: place, ...discord.naming('oi') });

    expect(await discord.ends(1)).toEqual([['answered', null]]);
    expect(asked).toBe(2);
  });

  test('of the bot’s own role reaches it, and of another does not', async () => {
    const discord = await connectDiscord({ flow });
    const guild = nextId();
    flow.discord.world.roles.push(
      { id: '601', tags: { bot_id: discord.botUserId } },
      { id: '602' }
    );
    discord.inServer({
      guild_id: guild,
      content: '<@&602> alguém?',
      mention_roles: ['602'],
    });
    discord.inServer({
      guild_id: guild,
      content: '<@&601> responde',
      mention_roles: ['601'],
    });

    expect(await discord.ends(2)).toEqual([
      ['unanswered', 'no_message'],
      ['answered', null],
    ]);
    expect(postedTo(flow)).toMatchObject([{ content: 'You said: responde' }]);
    expect(flow.discord.requestsTo('GET', /\/roles$/)).toHaveLength(1);
  });

  test('says nothing outside a thread when nobody names the bot', async () => {
    const discord = await connectDiscord({ flow });
    discord.inServer({ content: 'bom dia a todos' });

    await expectUnheard(discord.channelId);
  });

  test('is not read with the mode off', async () => {
    const discord = await connectDiscord({
      flow,
      modes: { dms: true, mention_threads: false },
    });
    discord.inServer(discord.naming('oi'));

    await expectUnheard(discord.channelId);
  });

  test('opens the thread once when a crash runs it again', async () => {
    const discord = await connectDiscord({ flow });
    const asked = { ...discord.naming('oi'), id: nextId() };
    // The attempt before opened it, and died before it was recorded.
    flow.discord.world.threads.add(asked.id);
    discord.inServer(asked);

    expect(await discord.ends(1)).toEqual([['answered', null]]);
    expect(postedTo(flow)).toMatchObject([{ channel: asked.id }]);
  });

  test('starts no session when Discord refuses the thread, and says so', async () => {
    const discord = await connectDiscord({ flow });
    const asked = {
      ...discord.naming('oi'),
      id: nextId(),
      channel_id: nextId(),
    };
    flow.discord.overrides.set(
      `POST /channels/${asked.channel_id}/messages/${asked.id}/threads`,
      () => {
        return { status: 403, body: { code: 50013 } };
      }
    );
    discord.inServer(asked);

    expect(await discord.ends(1)).toEqual([
      ['failed', 'CHANNEL_POST_REJECTED'],
    ]);
    expect(await conversationsOf(discord.channelId)).toEqual([]);
    expect(postedTo(flow)).toMatchObject([
      { channel: asked.channel_id, mentions: { parse: [], users: ['42'] } },
    ]);
  });

  test.each([
    ['asks to wait long', { status: 429, headers: { 'retry-after': '120' } }],
    ['asks to wait', { status: 429, headers: { 'retry-after': '1' } }],
    ['fails', { status: 503 }],
    ['does not answer', null],
  ])('waits for its thread when Discord %s', async (_, refusal) => {
    const discord = await connectDiscord({ flow });
    const asked = {
      ...discord.naming('oi'),
      id: nextId(),
      channel_id: nextId(),
    };
    const route = `POST /channels/${asked.channel_id}/messages/${asked.id}/threads`;
    flow.discord.overrides.set(route, () => {
      flow.discord.overrides.delete(route);
      return refusal && { body: {}, ...refusal };
    });
    discord.inServer(asked);

    expect(await discord.ends(1)).toEqual([['answered', null]]);
    expect(postedTo(flow)).toMatchObject([
      { channel: asked.id, content: 'You said: oi' },
    ]);
  });

  test('a route on the server’s id answers its messages alone', async () => {
    const discord = await connectDiscord({
      flow,
      default: { action: 'silence', agent_id: null },
    });
    await flow.project.post('/api/v1/channel-routes', {
      channel_id: discord.channelId,
      surface: 'guild_thread',
      match: { guild_id: GUILD },
      action: 'agent',
      agent_id: discord.agentId,
    });
    discord.inServer(discord.naming('aqui'));
    discord.inServer({ guild_id: '5001', ...discord.naming('ali') });

    expect(await discord.ends(2)).toEqual([
      ['answered', null],
      ['unanswered', 'silence'],
    ]);
    expect(threadsOpened()).toHaveLength(1);
  });
});

describe('who may be answered', () => {
  const allowing = (gate: Record<string, string[]>) => {
    return connectDiscord({ flow, default: { config: { discord: gate } } });
  };

  test('a member without an allowed role leaves no thread behind', async () => {
    const discord = await allowing({ allowed_role_ids: ['role_ops'] });
    discord.inServer(discord.naming('oi'));
    discord.inServer({
      ...discord.naming('oi'),
      member: { roles: ['role_ops'] },
    });

    expect(await discord.ends(2)).toEqual([
      ['unanswered', 'ignored'],
      ['answered', null],
    ]);
    expect(threadsOpened()).toHaveLength(1);
  });

  test('an allowed user needs no role', async () => {
    const discord = await allowing({
      allowed_role_ids: ['role_ops'],
      allowed_user_ids: ['42'],
    });
    discord.inServer(discord.naming('oi'));

    expect(await discord.ends(1)).toEqual([['answered', null]]);
  });

  test('a role list does not gate a direct message, a user list does', async () => {
    const byRole = await allowing({ allowed_role_ids: ['role_ops'] });
    byRole.direct();
    expect(await byRole.ends(1)).toEqual([['answered', null]]);

    const byUser = await allowing({ allowed_user_ids: ['43'] });
    byUser.direct();
    expect(await byUser.ends(1)).toEqual([['unanswered', 'ignored']]);
  });
});

describe('a bare mention', () => {
  const configured = (config: Record<string, unknown>) => {
    return connectDiscord({ flow, default: { config: { discord: config } } });
  };

  test('is left alone when the action says nothing of it', async () => {
    const discord = await configured({});
    discord.inServer(discord.naming());

    expect(await discord.ends(1)).toEqual([['unanswered', 'ignored']]);
    expect(threadsOpened()).toEqual([]);
  });

  test('gets the fixed answer beside it, with no run', async () => {
    const discord = await configured({ empty_mention_text: 'Diga algo.' });
    const asked = discord.inServer(discord.naming());

    expect(await discord.ends(1)).toEqual([['answered', null]]);
    expect(postedTo(flow)).toEqual([
      {
        channel: asked.channel_id,
        content: '<@42> Diga algo.',
        mentions: { parse: [], users: ['42'] },
      },
    ]);
    expect(flow.modelRequests).toEqual([]);
  });

  test.each([
    [
      'sent along',
      {
        referenced_message: {
          content: 'quebrou <@7>',
          mentions: [{ id: '7', username: 'ennio' }],
        },
      },
      'quebrou @ennio',
    ],
    [
      'read back',
      { message_reference: { message_id: '7001' } },
      'o deploy quebrou',
    ],
  ])('files the message it replies to, %s', async (_, reply, expected) => {
    flow.discord.world.messages.set('7001', { content: 'o deploy quebrou' });
    const discord = await configured({ use_replied_message: true });
    discord.inServer({ type: 19, ...discord.naming(), ...reply });

    expect(await discord.ends(1)).toEqual([['answered', null]]);
    expect(prompts()[0]).toContain(expected);
  });

  test('replying to one that is gone, or to nothing, is as bare as any', async () => {
    const discord = await configured({ use_replied_message: true });
    discord.inServer({
      type: 19,
      ...discord.naming(),
      message_reference: { message_id: '7999' },
    });

    expect(await discord.ends(1)).toEqual([['unanswered', 'ignored']]);
  });

  test('that says something files what it says, not what it replies to', async () => {
    const discord = await configured({ use_replied_message: true });
    discord.inServer({
      type: 19,
      ...discord.naming('abre um ticket'),
      referenced_message: { content: 'outra coisa' },
    });
    await discord.ends(1);

    expect(prompts()[0]).toContain('abre um ticket');
    expect(prompts()[0]).not.toContain('outra coisa');
  });
});

describe('an imported thread', () => {
  test('goes on in its session, with no mention', async () => {
    const { project } = flow;
    const agentId = await flow.createModelAgent();
    const [actorId, threadId, placeId] = [
      await project.post('/api/v1/actors', {
        project_id: project.projectId,
        name: 'thread',
      }),
      nextId(),
      nextId(),
    ];
    const sessionId = await project.post('/api/v1/sessions', {
      agent_id: agentId,
      actor_id: actorId,
    });
    await project.post(`/api/v1/sessions/${sessionId}/messages`, {
      message: 'dito antes',
    });
    flow.discord.world.channels.set(threadId, {
      id: threadId,
      type: 11,
      parent_id: placeId,
    });
    const imported = await project.admin
      .put('/api/v1/channel-imports/chan_DiscordImported')
      .send({
        project_id: project.projectId,
        kind: 'discord',
        connection: {
          routing_key: '8801',
          transport: 'socket',
          config: {
            application_id: '8801',
            modes: { dms: true, mention_threads: true },
          },
          credentials: { bot_token: '8801.secret' },
        },
        default: { action: 'agent', agent_id: agentId },
        addresses: [
          {
            id: 'addr_DiscordImported',
            identifier: `discord:channel:${placeId}`,
            actor_id: null,
            actor_bound: false,
          },
        ],
        conversations: [
          {
            address_id: 'addr_DiscordImported',
            thread: threadId,
            agent_id: agentId,
            session_id: sessionId,
            actor_id: actorId,
            state: {},
          },
        ],
      });
    expect(imported.status).toBe(200);
    const enabled = await project.admin
      .patch('/api/v1/channels/chan_DiscordImported')
      .send({ active: true });
    expect(enabled.status).toBe(200);

    flow.discord.say('8801', {
      type: 'MESSAGE_CREATE',
      data: {
        id: nextId(),
        type: 0,
        guild_id: GUILD,
        channel_id: threadId,
        author: { id: '42', username: 'ana' },
        content: 'e agora?',
      },
    });

    await pollUntil({
      read: () => {
        return postedTo(flow);
      },
      done: (posted) => {
        return posted.length === 1;
      },
    });
    const session = await sessionOf({ channelId: 'chan_DiscordImported' });
    expect(session.publicId).toBe(sessionId);
    expect(JSON.stringify(flow.modelRequests[0].messages)).toContain(
      'dito antes'
    );
  });
});
