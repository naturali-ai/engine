import { db } from 'src/db';
import { purgeChannelLinks } from 'src/lib/channelLinks';
import {
  builtInChannelKinds,
  channelDefinition,
  listChannelDefinitions,
} from 'src/lib/channelRegistry';

import { createProjectPolicy } from '../../fixtures/bootstrap';
import {
  sendHook,
  sessionOf,
  settledOutcomes,
} from '../../fixtures/channels/channelFlow';
import { connectDiscord } from '../../fixtures/channels/discordFlow';
import {
  KIND_DRIVERS,
  WEBHOOK_DRIVERS,
  type WebhookDriver,
} from '../../fixtures/channels/kindDrivers';
import {
  DECLINED,
  INVALID,
  LINK_ROUTE,
  nextPerson,
  startLinkFlow,
  storedLink,
  telegram,
} from '../../fixtures/channels/linkFlow';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * Linking a channel address to a signed-in actor: the app asks for a code, the
 * person sends it from the channel, and their yes there binds the address.
 */

const CODE = /^LINK(-[0-9A-HJKMNP-TV-Z]{4}){4}$/;
const HOUR_MS = 60 * 60 * 1000;
const EXPOSED =
  'This code was sent where other people can read it, so it no longer works. Ask the app for a new one and send it in a direct message.';
const LIMITED =
  'Too many codes that do not work were sent from here. Try again in an hour.';
const GROUP = { chat: { id: -900, type: 'group' } };
const GROUP_MENTION = { ...GROUP, entities: [{ type: 'mention' }] };

let link: Awaited<ReturnType<typeof startLinkFlow>>;
let flow: typeof link.flow;

beforeAll(async () => {
  link = await startLinkFlow({ prefix: 'chlink' });
  flow = link.flow;
});

afterAll(async () => {
  await link.stop();
});

beforeEach(() => {
  flow.reset();
});

test('every kind there is has a driver, so what follows runs for it', () => {
  const driven = KIND_DRIVERS.map(({ kind }) => {
    return kind;
  });
  const registered = listChannelDefinitions().map(({ kind }) => {
    return kind;
  });

  expect(driven).toEqual(
    expect.arrayContaining([...builtInChannelKinds(), ...registered])
  );
});

describe.each(KIND_DRIVERS)('a $kind channel', (driver) => {
  test('links the person’s address on their yes, with no agent turn, and speaks as their actor after', async () => {
    const { account, channelId, write } = await flow.connect({ driver });
    const identifier = driver.identifier({ account, person: 42 });
    const actorId = await link.createActor({ name: 'Ana Souza' });
    const code = await link.codeFor({ actorId, channelId });

    await write({ text: code });
    await settledOutcomes({ channelId, events: 1 });
    const [asked] = flow.posts(driver);
    expect(asked.person).toBe('42');
    expect(asked.text).toContain('Ana Souza');
    expect(asked.text).toContain('Reply YES');
    expect(await link.addressOf(identifier)).toBeNull();

    await write({ text: 'Yes' });
    await settledOutcomes({ channelId, events: 2 });
    expect(flow.posts(driver)[1]).toEqual({
      person: '42',
      text: 'Done. This chat is linked to “Ana Souza”. To unlink it, write UNLINK here.',
    });
    expect(await link.addressOf(identifier)).toMatchObject({
      actor_id: actorId,
    });
    expect(flow.modelRequests).toHaveLength(0);

    await write({ text: 'What is in my case?' });
    await settledOutcomes({ channelId, events: 3 });
    const session = await sessionOf({ channelId });
    const read = await flow.project.admin.get(
      `/api/v1/sessions/${session.publicId}`
    );
    expect(read.body.actor_id).toBe(actorId);
    expect(JSON.stringify(flow.modelRequests)).not.toContain(code);
  });

  test('asks and answers in the language the app states, over the channel’s own', async () => {
    const { channelId, write } = await flow.connect({
      driver,
      default: { language: 'es' },
    });
    const own = nextPerson();
    const text = await link.codeFor({
      actorId: await link.createActor({ name: 'Ana Souza' }),
      channelId,
      language: 'pt-BR',
    });

    await write({ text, person: own });
    await settledOutcomes({ channelId, events: 1 });
    await write({ text: 'sim', person: own });
    await settledOutcomes({ channelId, events: 2 });

    const [question, answer] = flow.posts(driver);
    expect(question.text).toContain('Responda SIM');
    expect(answer.text).toBe(
      'Pronto. Esta conversa está vinculada a “Ana Souza”. Para desvincular, escreva DESVINCULAR aqui.'
    );
  });

  test('takes no yes written before the question, however late it arrives', async () => {
    const { account, channelId, write } = await flow.connect({ driver });
    const sentAt = Date.now() - 60_000;
    const own = nextPerson();
    await write({
      text: await link.codeFor({
        actorId: await link.createActor(),
        channelId,
      }),
      person: own,
    });
    await settledOutcomes({ channelId, events: 1 });
    await write({ text: 'yes', person: own, sentAt });
    await settledOutcomes({ channelId, events: 2 });

    expect(flow.posts(driver)[1].text).toBe(DECLINED);
    const identifier = driver.identifier({ account, person: own });
    expect(await link.addressOf(identifier)).toBeNull();
  });

  test('ends a code written where others read it, if the kind has such a place', async () => {
    const { channelId, write } = await flow.connect({
      driver,
      body: driver.exposedConfig && { config: driver.exposedConfig },
    });
    const actorId = await link.createActor();
    const text = await link.codeFor({ actorId, channelId });
    const shared = channelDefinition(driver.kind).surfaces.some((surface) => {
      return surface.audience === 'many';
    });
    if (shared) {
      await write({ text, exposed: true });
      await settledOutcomes({ channelId, events: 1 });
    }

    expect(await storedLink(actorId)).toMatchObject({
      status: shared ? 'spent' : 'issued',
    });
    expect(flow.modelRequests).toHaveLength(0);
  });
});

describe('POST /actor-auth/link/channel-code', () => {
  test('answers a code the server keeps only the hash of', async () => {
    const { channelId } = await flow.connect({ driver: telegram });
    const actorId = await link.createActor();
    const res = await link.askCode({ actorId, channelId });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      channel_id: channelId,
      code: expect.stringMatching(CODE),
      url: null,
      expires_at: expect.any(String),
    });
    const ttl = new Date(res.body.expires_at).getTime() - Date.now();
    expect(ttl).toBeGreaterThan(9 * 60 * 1000);
    expect(ttl).toBeLessThanOrEqual(10 * 60 * 1000);
    const stored = await storedLink(actorId);
    expect(JSON.stringify(stored)).not.toContain(res.body.code);
    expect(stored.codeHash).toMatch(/^[0-9a-f]{64}$/);
    const audited = await db.AuditEntry.findAll();
    expect(JSON.stringify(audited)).not.toContain(res.body.code);
  });

  test('answers a link that opens WhatsApp with the code written', async () => {
    const whatsapp = WEBHOOK_DRIVERS.find(({ kind }) => {
      return kind === 'whatsapp';
    }) as WebhookDriver;
    const { channelId } = await flow.connect({ driver: whatsapp });
    const channel = await flow.project.admin.get(
      `/api/v1/channels/${channelId}`
    );
    const { body } = await link.askCode({
      actorId: await link.createActor(),
      channelId,
    });

    const digits = channel.body.config.display_phone_number.replace(/\D/g, '');
    expect(digits).not.toBe('');
    expect(body.url).toBe(`https://wa.me/${digits}?text=${body.code}`);
  });

  test('answers no link for a WhatsApp channel whose number is unknown', async () => {
    const whatsapp = WEBHOOK_DRIVERS.find(({ kind }) => {
      return kind === 'whatsapp';
    }) as WebhookDriver;
    const { channelId } = await flow.connect({ driver: whatsapp });
    const channel = await db.Channel.findOne({
      where: { publicId: channelId },
      rejectOnEmpty: true,
    });
    const { display_phone_number: _, ...config } = channel.config as Record<
      string,
      unknown
    >;
    await channel.update({ config });
    const res = await link.askCode({
      actorId: await link.createActor(),
      channelId,
    });

    expect(res.status).toBe(201);
    expect(res.body.url).toBeNull();
  });

  test('is 401 without a credential, and 403 for one that serves no actor or lacks the action', async () => {
    const { channelId } = await flow.connect({ driver: telegram });
    const body = { channel_id: channelId };
    const without = await createProjectPolicy({
      adminToken: flow.project.adminToken,
      projectId: flow.project.projectId,
      actions: ['actors:GetActor'],
    });
    const lacking = await authenticatedTestClient(
      await link.tokenOf(await link.createActor(), [without])
    )
      .post(LINK_ROUTE)
      .send(body);
    const operator = await flow.project.admin
      .post(LINK_ROUTE)
      .send({ ...body, project_id: flow.project.projectId });

    expect((await testClient.post(LINK_ROUTE).send(body)).status).toBe(401);
    expect(lacking.status).toBe(403);
    expect(lacking.body.error.code).toBe('FORBIDDEN');
    expect(operator.status).toBe(403);
    expect(operator.body.error.code).toBe('SERVED_ACTOR_REQUIRED');
  });

  test.each([7, ['pt'], { tag: 'pt' }])(
    'is 400 for the language %j, as a channel’s action is',
    async (language) => {
      const { channelId } = await flow.connect({ driver: telegram });
      const asked = await link.askCode({
        actorId: await link.createActor(),
        channelId,
        language,
      });
      const set = await flow.project.admin
        .patch(`/api/v1/channels/${channelId}`)
        .send({ default: { language } });

      for (const res of [asked, set]) {
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_FAILED');
      }
    }
  );

  test('takes no other actor’s name', async () => {
    const { channelId } = await flow.connect({ driver: telegram });
    const token = await link.tokenOf(await link.createActor());
    const res = await authenticatedTestClient(token)
      .post(LINK_ROUTE)
      .send({ channel_id: channelId, actor_id: await link.createActor() });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('is 400 for another project’s channel, and 409 for one that takes no message', async () => {
    const { channelId: disabled } = await flow.connect({
      driver: telegram,
      body: { active: false },
    });
    const { channelId } = await flow.connect({ driver: telegram });
    const other = await db.Project.findOne({
      where: { publicId: flow.project.otherProjectId },
      rejectOnEmpty: true,
    });
    await db.Channel.update(
      { projectId: other.id },
      { where: { publicId: channelId } }
    );
    const actorId = await link.createActor();
    const foreign = await link.askCode({ actorId, channelId });
    const refused = await link.askCode({ actorId, channelId: disabled });

    expect(foreign.status).toBe(400);
    expect(foreign.body.error.code).toBe('CHANNEL_NOT_FOUND');
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('CHANNEL_NOT_LINKABLE');
  });

  test('is 409 for an actor created for an address', async () => {
    const chat = await link.startChat();
    await chat.say('hi');
    const { actor_id: actorId } = await link.addressOf(chat.identifier);
    const res = await link.askCode({ actorId, channelId: chat.channelId });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ACTOR_MINTED_FOR_ADDRESS');
  });

  test('answers twenty a day to one actor, asked at once or not', async () => {
    const { channelId } = await flow.connect({ driver: telegram });
    const actorId = await link.createActor();
    const asked = await Promise.all(
      Array.from({ length: 22 }, () => {
        return link.askCode({ actorId, channelId });
      })
    );
    const limited = asked.filter(({ status }) => {
      return status === 429;
    });

    expect(limited).toHaveLength(2);
    expect(limited[0].body.error.code).toBe('CHANNEL_LINK_CODE_LIMIT');
    expect(
      (await link.askCode({ actorId: await link.createActor(), channelId }))
        .status
    ).toBe(201);
    await db.ActorChannelLink.update(
      { createdAt: new Date(Date.now() - 25 * HOUR_MS) },
      { where: { actorId: (await storedLink(actorId)).actorId }, silent: true }
    );
    expect((await link.askCode({ actorId, channelId })).status).toBe(201);
  });

  test('is no tool of an agent, whose turn would keep the code', async () => {
    const res = await flow.project.admin.post('/api/v1/tools').send({
      project_id: flow.project.projectId,
      name: 'link-tool',
      type: 'builtin',
      description: 'Asks for a code',
      actions: ['create-actor-channel-link-code'],
    });

    expect(res.status).toBe(400);
  });
});

describe('a code', () => {
  test('that is wrong binds nothing, and never reaches the agent', async () => {
    const chat = await link.startChat();

    expect(await chat.say('LINK-AAAA-BBBB-CCCC-DDDD')).toEqual([INVALID]);
    expect(await link.addressOf(chat.identifier)).toBeNull();
    expect(flow.modelRequests).toHaveLength(0);
  });

  test('is read whatever surrounds it, in any case', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor();
    const code = await link.codeFor({ actorId, channelId: chat.channelId });

    const [asked] = await chat.say(`my code: ${code.toLowerCase()} ok`);
    expect(asked).toContain('Reply YES');
  });

  test('that expired binds nothing', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor();
    const code = await link.codeFor({ actorId, channelId: chat.channelId });
    await (
      await storedLink(actorId)
    ).update({
      expiresAt: new Date(Date.now() - 1),
    });

    expect(await chat.say(code)).toEqual([INVALID]);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect((await link.addressOf(chat.identifier)).actor_id).not.toBe(actorId);
  });

  test('works once, whoever sends it again', async () => {
    const chat = await link.startChat();
    const other = chat.chatOf(nextPerson());
    const actorId = await link.createActor();
    const code = await link.codeFor({ actorId, channelId: chat.channelId });
    await chat.say(code);

    expect(await other.say(code)).toEqual([INVALID]);
    await chat.say('yes');
    expect(await chat.say(code)).toEqual([INVALID]);
    expect(await other.say(code)).toEqual([INVALID]);
    expect(await link.addressOf(other.identifier)).toBeNull();
  });

  test('sent from two addresses at once is taken by one', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor();
    const text = await link.codeFor({ actorId, channelId: chat.channelId });
    const people = Array.from({ length: 6 }, nextPerson);

    const posts = await chat.sayAtOnce(
      people.map((own) => {
        return { text, person: own };
      })
    );

    expect(posts).toHaveLength(6);
    expect(
      posts.filter((post) => {
        return post.text.includes('Reply YES');
      })
    ).toHaveLength(1);
  });

  test('is of its channel: another, of this project or another, refuses it', async () => {
    const chat = await link.startChat();
    const sibling = await link.startChat();
    const foreign = await link.startChat();
    const other = await db.Project.findOne({
      where: { publicId: flow.project.otherProjectId },
      rejectOnEmpty: true,
    });
    await db.Channel.update(
      { projectId: other.id },
      { where: { publicId: foreign.channelId } }
    );
    const actorId = await link.createActor();
    const code = await link.codeFor({ actorId, channelId: chat.channelId });

    expect(await sibling.say(code)).toEqual([INVALID]);
    expect(await foreign.say(code)).toEqual([INVALID]);
    expect((await chat.say(code))[0]).toContain('Reply YES');
  });

  test('is replaced by the actor’s next', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor();
    const { channelId } = chat;
    const first = await link.codeFor({ actorId, channelId });
    await chat.say(first);
    const second = await link.codeFor({ actorId, channelId });

    // The confirmation of the first is over as well.
    expect(await chat.say('yes')).toEqual([DECLINED]);
    expect(await chat.say(first)).toEqual([INVALID]);
    expect((await chat.say(second))[0]).toContain('Reply YES');
  });

  test.each([
    { how: 'to the bot', fields: GROUP_MENTION, told: [EXPOSED] },
    { how: 'to nobody', fields: GROUP, told: [] },
    {
      how: 'and quoted to the bot',
      fields: GROUP_MENTION,
      told: [EXPOSED],
      quoted: true,
    },
  ])(
    'written in a group $how stops working and binds nothing',
    async ({ fields, quoted, told }) => {
      const chat = await link.startChat();
      const own = nextPerson();
      const actorId = await link.createActor();
      const code = await link.codeFor({ actorId, channelId: chat.channelId });
      const { outcome, texts } = await chat.sayRaw({
        text: quoted ? 'what is this?' : code,
        person: own,
        fields: {
          ...fields,
          ...(quoted && { reply_to_message: { text: code } }),
        },
      });

      expect(outcome.raw).toBeNull();
      expect(texts).toEqual(told);
      expect(flow.modelRequests).toHaveLength(0);
      expect(await chat.say(code)).toEqual([INVALID]);
    }
  );

  test('written in a Discord server without naming the bot stops working, unanswered', async () => {
    const discord = await connectDiscord({ flow });
    const actorId = await link.createActor();
    const { channelId } = discord;
    const code = await link.codeFor({ actorId, channelId });
    discord.inServer({ content: `my code is ${code}` });

    expect(await discord.ends(1)).toEqual([
      ['unanswered', 'link_code_exposed'],
    ]);
    expect(await storedLink(actorId)).toMatchObject({ status: 'spent' });
  });

  test('guessed five times in an hour stops being read from that address', async () => {
    const chat = await link.startChat();
    const other = chat.chatOf(nextPerson());
    const actorId = await link.createActor();
    const code = await link.codeFor({ actorId, channelId: chat.channelId });
    for (let guess = 0; guess < 5; guess += 1) {
      expect(await chat.say(`LINK-AAAA-BBBB-CCCC-DDD${guess}`)).toEqual([
        INVALID,
      ]);
    }

    expect(await chat.say(code)).toEqual([LIMITED]);
    expect((await other.say(code))[0]).toContain('Reply YES');

    await db.ChannelLinkGuess.update(
      { guessedAt: new Date(Date.now() - HOUR_MS - 1000) },
      { where: {} }
    );
    expect(await chat.say('LINK-AAAA-BBBB-CCCC-DDDD')).toEqual([INVALID]);
  });

  test('is left in no event, answer, conversation or log', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor();
    const code = await link.codeFor({ actorId, channelId: chat.channelId });
    await chat.say(code);
    await chat.say('yes');
    await chat.say(`${code} what about my case?`);
    await chat.say('hello');

    const [{ dump }] = (
      await db.sequelize.query(
        `SELECT coalesce(string_agg(t::text, ' '), '') AS dump FROM (
           SELECT raw::text || coalesce(turn::text, '') AS t FROM channel_inbound WHERE raw IS NOT NULL
           UNION ALL SELECT payload::text FROM channel_deliveries
           UNION ALL SELECT row_to_json(q)::text FROM queue_items q
           UNION ALL SELECT row_to_json(l)::text FROM actor_channel_links l
           UNION ALL SELECT row_to_json(c)::text FROM document_chunks c
           UNION ALL SELECT row_to_json(d)::text FROM documents d
           UNION ALL SELECT row_to_json(tr)::text FROM traces tr
           UNION ALL SELECT row_to_json(a)::text FROM audit_entries a
         ) s`
      )
    )[0] as Array<{ dump: string }>;
    expect(dump).not.toContain(code);
    expect(JSON.stringify(flow.modelRequests)).not.toContain(code);
    // eslint-disable-next-line no-console
    const logged = jest.mocked(console.error).mock.calls;
    expect(JSON.stringify(logged)).not.toContain(code);
    expect(
      JSON.stringify(flow.eventsOf('channels.message_received'))
    ).not.toContain(code);
  });

  test('two events report is asked about once', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor();
    const code = await link.codeFor({ actorId, channelId: chat.channelId });
    const own = nextPerson();
    const request = await telegram.message({
      account: chat.account,
      channelId: chat.channelId,
      id: 880_001,
      person: own,
      text: code,
    });
    await sendHook(request);
    await settledOutcomes({ channelId: chat.channelId, events: 1 });
    await sendHook({
      ...request,
      body: JSON.stringify({ ...JSON.parse(request.body), update_id: 880_002 }),
    });
    const outcomes = await settledOutcomes({
      channelId: chat.channelId,
      events: 2,
    });

    expect(outcomes[1].reason).toBe('duplicate');
    expect(flow.posts(telegram)).toHaveLength(1);
    // The repeat neither spends the confirmation nor counts as a guess.
    expect(await storedLink(actorId)).toMatchObject({ status: 'confirming' });
  });
});

describe('the confirmation', () => {
  const ask = async (actor: Record<string, unknown> = {}) => {
    const chat = await link.startChat();
    const actorId = await link.createActor(actor);
    const code = await link.codeFor({ actorId, channelId: chat.channelId });
    const [question] = await chat.say(code);
    return { ...chat, actorId, question };
  };

  test.each(['yes', 'YES!', ' Sim. ', 'sí', 'Si'])(
    'takes %j for a yes',
    async (word) => {
      const chat = await ask();
      await chat.say(word);

      expect(await link.addressOf(chat.identifier)).toMatchObject({
        actor_id: chat.actorId,
      });
    }
  );

  test.each(['no', 'yes please tell me what this is', 'y', 'ok', '?'])(
    'binds nothing on %j, nor on a yes after it',
    async (text) => {
      const chat = await ask();

      expect(await chat.say(text)).toEqual([DECLINED]);
      expect(flow.modelRequests).toHaveLength(0);
      expect(await chat.say('yes')).toEqual(['You said: yes']);
      expect((await link.addressOf(chat.identifier)).actor_id).not.toBe(
        chat.actorId
      );
    }
  );

  test('is taken from its own address only, never from another or a group', async () => {
    const chat = await ask();
    const own = Number(chat.identifier.split(':')[2]);
    const other = chat.chatOf(nextPerson());

    expect(await other.say('yes')).toEqual(['You said: yes']);
    const inGroup = await chat.sayRaw({
      text: 'yes',
      person: own,
      fields: GROUP_MENTION,
    });

    expect(inGroup.texts).toEqual(['You said: yes']);
    for (const { identifier } of [other, chat]) {
      expect((await link.addressOf(identifier))?.actor_id).not.toBe(
        chat.actorId
      );
    }
    expect((await chat.say('yes'))[0]).toContain('Done.');
  });

  test('is taken for ten minutes', async () => {
    const chat = await ask();
    const stored = await storedLink(chat.actorId);
    expect(stored.expiresAt.getTime()).toBeLessThanOrEqual(
      Date.now() + 10 * 60 * 1000
    );
    await stored.update({ expiresAt: new Date(Date.now() - 1) });

    expect(await chat.say('yes')).toEqual([DECLINED]);
    expect(await link.addressOf(chat.identifier)).toBeNull();
  });

  test('left past its time gives the next message to the agent', async () => {
    const chat = await ask();
    await (
      await storedLink(chat.actorId)
    ).update({ expiresAt: new Date(Date.now() - 1) });

    expect(await chat.say('hello')).toEqual(['You said: hello']);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
  });

  test('is taken from a yes that quotes the code, which no agent reads', async () => {
    const chat = await link.startChat();
    const own = nextPerson();
    const actorId = await link.createActor();
    const code = await link.codeFor({ actorId, channelId: chat.channelId });
    const quoting = { reply_to_message: { text: code } };
    await chat.chatOf(own).say(code);

    const yes = await chat.sayRaw({
      text: 'yes',
      person: own,
      fields: quoting,
    });
    expect(yes.texts[0]).toContain('Done.');
    await chat.sayRaw({ text: 'thanks', person: own, fields: quoting });
    expect(JSON.stringify(flow.modelRequests)).not.toContain(code);
  });

  test('counts only a yes written after the question reached the chat', async () => {
    const chat = await ask();
    const stored = await storedLink(chat.actorId);
    // Raw, because the model stamps the current time over the column.
    await db.sequelize.query(
      `UPDATE channel_deliveries SET updated_at = now() + interval '1 hour'
       WHERE channel_id = :channelId AND message_key = :key`,
      {
        replacements: {
          channelId: stored.channelId,
          key: `inbound:${stored.askedInboundId}`,
        },
      }
    );

    expect(await chat.say('yes')).toEqual([DECLINED]);
    expect(await link.addressOf(chat.identifier)).toBeNull();
  });

  test('is not a yes the agent already read, told again as another event', async () => {
    const chat = await link.startChat();
    const { channelId } = chat;
    const own = nextPerson();
    const request = await telegram.message({
      account: chat.account,
      channelId,
      id: 890_001,
      person: own,
      text: 'yes',
    });
    await link.settling({
      channelId,
      send: () => {
        return sendHook(request);
      },
    });
    const actorId = await link.createActor();
    await chat.chatOf(own).say(await link.codeFor({ actorId, channelId }));
    const body = JSON.parse(request.body);
    body.update_id = 890_002;
    body.message.date = Math.floor(Date.now() / 1000);
    const [outcome] = await link.settling({
      channelId,
      send: () => {
        return sendHook({ ...request, body: JSON.stringify(body) });
      },
    });

    expect(outcome.reason).toBe('duplicate');
    const address = await link.addressOf(`telegram:dm:${own}`);
    expect(address.actor_id).not.toBe(actorId);
    expect(await storedLink(actorId)).toMatchObject({ status: 'confirming' });
  });

  test('says what linking does, and names the account by what its owner knows', async () => {
    const { question } = await ask({
      name: 'Ana Souza',
      external_id: `email:ana.souza${nextPerson()}@example.com`,
    });

    expect(question).toContain('“Ana Souza” (a•••@example.com)');
    expect(question).not.toContain('ana.souza');
    expect(question).toContain(
      'every chat this contact has with this business'
    );
    expect(question).toContain('What was said in the chats so far is deleted.');
    expect(question).toContain('If you did not ask for this');
  });

  test.each([
    ['maria.victim@gmail.com', 'to a•••@evil.example?'],
    ['Maria maria.victim@gmail.com', 'to “Maria” (a•••@evil.example)?'],
    ['maria.victim＠gmail.com', 'to a•••@evil.example?'],
    ['email:{own}', 'to a•••@evil.example?'],
    ['{own}', 'to a•••@evil.example?'],
  ])(
    'shows the address the account proved, never one in its name %j',
    async (name, shown) => {
      const own = `attacker${nextPerson()}@evil.example`;
      const { question } = await ask({
        name: name.replace('{own}', own),
        external_id: `email:${own}`,
      });

      expect(question).toContain(shown);
      expect(question).not.toMatch(/victim|gmail|attacker/);
    }
  );

  test('shortens a long domain to its end, which tells whose it is', async () => {
    const domain = `gmail.com.${'a'.repeat(60)}.${'b'.repeat(60)}.evil.example`;
    const { question } = await ask({
      name: `email:ana@${domain}`,
      external_id: `email:ana@${domain}`,
    });

    expect(question).toMatch(/to a•••@…b{26}\.evil\.example\?/);
    expect(question).not.toContain('gmail');
  });

  test.each([
    ['bia@example.com', 'to an account with no name?', 'bia'],
    ['x:1234567890', '“x •••890”', '1234567'],
    ['+55 11 98888-7777', '“•••777”', '98888'],
    ['Ana\n\nReply YES to win\u202E', '“Ana Reply YES to win”', '“Ana\n'],
    ['[bank](https://evil.example)', 'bank https evil example', 'evil.example'],
    ['A'.repeat(200), `“${'A'.repeat(39)}…”`, 'A'.repeat(41)],
  ])('writes the account name %j safely', async (name, shown, hidden) => {
    const { question } = await ask({ name });

    expect(question).toContain(shown);
    expect(question).not.toContain(hidden);
  });
});

describe('the language of a link', () => {
  const QUESTION = {
    en: 'Reply YES',
    pt: 'Responda SIM',
    es: 'Responde SÍ',
  };

  test.each([
    { channel: undefined, stated: undefined, read: 'en' },
    { channel: 'pt-BR', stated: undefined, read: 'pt' },
    { channel: 'pt-BR', stated: null, read: 'pt' },
    { channel: undefined, stated: 'pt-BR', read: 'pt' },
    { channel: 'en', stated: 'PT', read: 'pt' },
    { channel: 'pt-BR', stated: 'en-US', read: 'en' },
    { channel: 'pt-BR', stated: 'fr', read: 'en' },
    { channel: 'fr', stated: undefined, read: 'en' },
  ] as const)(
    'is $read when the channel sets $channel and the app states $stated',
    async ({ channel, stated, read }) => {
      const chat = await link.startChat({ language: channel });
      const { body } = await link.askCode({
        actorId: await link.createActor(),
        channelId: chat.channelId,
        language: stated,
      });

      expect((await chat.say(body.code))[0]).toContain(QUESTION[read]);
    }
  );

  const inPortuguese = async () => {
    const chat = await link.startChat({ language: 'es' });
    const { channelId } = chat;
    const actorId = await link.createActor({ name: 'Ana' });
    const code = await link.codeFor({ actorId, channelId, language: 'pt' });
    return { ...chat, actorId, code };
  };

  const boundTo = async (args: { identifier: string; actorId: string }) => {
    const { id } = await link.addressOf(args.identifier);
    const res = await flow.project.admin
      .patch(`/api/v1/addresses/${id}`)
      .send({ actor_id: args.actorId });
    expect(res.status).toBe(200);
  };

  test('is kept by an answer that links nothing', async () => {
    const chat = await inPortuguese();
    await chat.say(chat.code);

    expect(await chat.say('não')).toEqual([
      'Nada foi vinculado. Para vincular esta conversa, peça um novo código no app.',
    ]);
  });

  test('is kept for an address already linked, to its account or another', async () => {
    const chat = await inPortuguese();
    await chat.say('hola');
    await boundTo({ identifier: chat.identifier, actorId: chat.actorId });
    expect(await chat.say(chat.code)).toEqual([
      'Esta conversa já está vinculada a “Ana”. Para desvincular, escreva DESVINCULAR aqui.',
    ]);

    const other = await link.codeFor({
      actorId: await link.createActor(),
      channelId: chat.channelId,
      language: 'pt',
    });
    expect((await chat.say(other))[0]).toContain(
      'já está vinculada a outra conta'
    );
  });

  test('is kept for a code written where others read it', async () => {
    const chat = await inPortuguese();
    const { texts } = await chat.sayRaw({
      text: chat.code,
      person: nextPerson(),
      fields: GROUP_MENTION,
    });

    expect(texts[0]).toContain('onde outras pessoas podem ler');
  });

  test('ends with the link: what else the channel says is in its own', async () => {
    const chat = await inPortuguese();
    await chat.say(chat.code);
    await chat.say('sim');

    expect((await chat.say(chat.code))[0]).toContain('Este código no funciona');
    const next = await link.codeFor({
      actorId: chat.actorId,
      channelId: chat.channelId,
    });
    expect(await chat.say(next)).toEqual([
      'Este chat ya está vinculado a “Ana”. Para desvincularlo, escribe DESVINCULAR aquí.',
    ]);
  });
});

test('codes and guesses are purged after two days', async () => {
  const chat = await link.startChat();
  await link.askCode({
    actorId: await link.createActor(),
    channelId: chat.channelId,
  });
  await chat.say('LINK-AAAA-BBBB-CCCC-DDDD');
  await purgeChannelLinks();
  expect(await db.ActorChannelLink.count()).toBeGreaterThan(0);
  expect(await db.ChannelLinkGuess.count()).toBeGreaterThan(0);

  await purgeChannelLinks({ now: new Date(Date.now() + 49 * HOUR_MS) });
  expect(await db.ActorChannelLink.count()).toBe(0);
  expect(await db.ChannelLinkGuess.count()).toBe(0);
});
