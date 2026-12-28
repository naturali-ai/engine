import crypto from 'node:crypto';

import { Op } from '@ttoss/postgresdb';
import { db } from 'src/db';
import { purgeChannelLinks } from 'src/lib/channelLinks';

import { createProjectPolicy } from '../../fixtures/bootstrap';
import {
  sendHook,
  sessionOf,
  settledOutcomes,
} from '../../fixtures/channels/channelFlow';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import {
  KIND_DRIVERS,
  WEBHOOK_DRIVERS,
  type WebhookDriver,
} from '../../fixtures/channels/kindDrivers';
import { pollUntil } from '../../fixtures/poll';
import { authenticatedTestClient, testClient } from '../../testClient';

/**
 * Linking a channel address to a signed-in actor: the app asks for a code, the
 * person sends it from the channel, and their yes there binds the address.
 */

const ROUTE = '/api/v1/actor-auth/link/channel-code';
const AUDIENCE = 'https://app.example.com';
const CODE = /^LINK(-[0-9A-HJKMNP-TV-Z]{4}){4}$/;
const HOUR_MS = 60 * 60 * 1000;
const SAVED_ENV = ['TOOL_ASSERTION_PRIVATE_KEY', 'ACTOR_TOKEN_AUDIENCE'].map(
  (name) => {
    return [name, process.env[name]] as const;
  }
);

const INVALID =
  'This code does not work: it is wrong, used or expired. Ask the app for a new one and send it here.';
const DECLINED =
  'Nothing was linked. To link this chat, ask the app for a new code.';
const HELD =
  'This chat is already linked to another account, so nothing changed. Unlink it there first, then ask the app for a new code.';
const EXPOSED =
  'This code was sent where other people can read it, so it no longer works. Ask the app for a new one and send it in a direct message.';
const LIMITED =
  'Too many codes that do not work were sent from here. Try again in an hour.';

const telegram = WEBHOOK_DRIVERS.find(({ kind }) => {
  return kind === 'telegram';
}) as WebhookDriver;

let flow: Awaited<ReturnType<typeof startChannelFlow>>;
let linkPolicy: string;
let person = 50_000;
let sequence = 0;

const nextPerson = (): number => {
  person += 1;
  return person;
};

const createActor = async (
  body: Record<string, unknown> = {}
): Promise<string> => {
  sequence += 1;
  return flow.project.post('/api/v1/actors', {
    project_id: flow.project.projectId,
    name: `Ana ${sequence}`,
    ...body,
  });
};

/** The person's own credential, as the app holds it. */
const tokenOf = async (
  actorId: string,
  policyIds = [linkPolicy]
): Promise<string> => {
  const res = await flow.project.admin.post('/api/v1/actor-tokens').send({
    actor_id: actorId,
    audience: AUDIENCE,
    policy_ids: policyIds,
  });
  expect(res.status).toBe(201);
  return res.body.access_token;
};

const askCode = async (args: { actorId: string; channelId: string }) => {
  return authenticatedTestClient(await tokenOf(args.actorId))
    .post(ROUTE)
    .send({ channel_id: args.channelId });
};

const codeFor = async (args: {
  actorId: string;
  channelId: string;
}): Promise<string> => {
  const res = await askCode(args);
  expect(res.status).toBe(201);
  return res.body.code;
};

const addressOf = async (identifier: string) => {
  const res = await flow.project.admin.get(
    `/api/v1/addresses?project_id=${flow.project.projectId}&identifier=${identifier}`
  );
  expect(res.status).toBe(200);
  return res.body.data[0] ?? null;
};

const statusOf = async (path: string): Promise<number> => {
  return (await flow.project.admin.get(path)).status;
};

/** Runs `send` and waits for its events alone: a link erases those before it. */
const settling = async (args: {
  channelId: string;
  events?: number;
  send: () => Promise<unknown>;
}) => {
  const channel = await db.Channel.findOne({
    where: { publicId: args.channelId },
    rejectOnEmpty: true,
  });
  const where = { channelId: channel.id as number };
  const last = (await db.ChannelInbound.max('id', { where })) as number | null;
  await args.send();
  const rows = await pollUntil({
    read: () => {
      return db.ChannelInbound.findAll({
        where: { ...where, id: { [Op.gt]: last ?? 0 } },
        order: [['id', 'ASC']],
      });
    },
    done: (found) => {
      return (
        found.length === (args.events ?? 1) &&
        found.every(({ status }) => {
          return status !== 'pending';
        })
      );
    },
  });
  await pollUntil({
    read: () => {
      return db.ChannelDelivery.count({ where: { status: 'pending' } });
    },
    done: (pending) => {
      return pending === 0;
    },
  });
  return rows;
};

/** A Telegram channel, and one person's chat with it. */
const startChat = async (args: { person?: number } = {}) => {
  const connected = await flow.connect({ driver: telegram });
  const { channelId } = connected;
  const chatOf = (own: number) => {
    return {
      identifier: `telegram:dm:${own}`,
      /** Sends a text and answers what the chat reads back. */
      say: async (text: string): Promise<string[]> => {
        const before = flow.posts(telegram).length;
        await settling({
          channelId,
          send: () => {
            return connected.write({ text, person: own });
          },
        });
        return flow
          .posts(telegram)
          .slice(before)
          .map((post) => {
            expect(post.person).toBe(String(own));
            return post.text;
          });
      },
    };
  };
  return {
    ...connected,
    chatOf,
    ...chatOf(args.person ?? nextPerson()),
    /** Several messages at once, each from its own chat. */
    sayAtOnce: async (messages: Array<{ text: string; person: number }>) => {
      const before = flow.posts(telegram).length;
      await settling({
        channelId,
        events: messages.length,
        send: () => {
          return Promise.all(messages.map(connected.write));
        },
      });
      return flow.posts(telegram).slice(before);
    },
    /** A message with more than its text: the chat it is in, or what it quotes. */
    sayRaw: async (message: {
      text: string;
      person: number;
      fields: Record<string, unknown>;
    }) => {
      sequence += 1;
      const before = flow.posts(telegram).length;
      const request = await telegram.message({
        account: connected.account,
        channelId,
        id: 700_000 + sequence,
        person: message.person,
        text: message.text,
      });
      const body = JSON.parse(request.body);
      Object.assign(body.message, message.fields);
      const [outcome] = await settling({
        channelId,
        send: () => {
          return sendHook({ ...request, body: JSON.stringify(body) });
        },
      });
      const posts = flow.posts(telegram).slice(before);
      return {
        outcome,
        texts: posts.map(({ text }) => {
          return text;
        }),
      };
    },
  };
};

const GROUP = { chat: { id: -900, type: 'group' } };
const GROUP_MENTION = { ...GROUP, entities: [{ type: 'mention' }] };

const storedLink = async (actorId: string) => {
  const rows = await db.ActorChannelLink.findAll({
    include: [{ model: db.Actor, as: 'actor', where: { publicId: actorId } }],
    order: [['id', 'DESC']],
  });
  return rows[0];
};

beforeAll(async () => {
  process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
    .generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
  flow = await startChannelFlow({ prefix: 'chlink' });
  linkPolicy = await createProjectPolicy({
    adminToken: flow.project.adminToken,
    projectId: flow.project.projectId,
    actions: ['actor-auth:CreateActorChannelLinkCode'],
  });
});

afterAll(async () => {
  await flow.stop();
  for (const [name, value] of SAVED_ENV) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

beforeEach(() => {
  flow.reset();
});

describe.each(KIND_DRIVERS)('a $kind channel', (driver) => {
  test('links the person’s address on their yes, with no agent turn, and speaks as their actor after', async () => {
    const { account, channelId, write } = await flow.connect({ driver });
    const identifier = driver.identifier({ account, person: 42 });
    const actorId = await createActor({ name: 'Ana Souza' });
    const code = await codeFor({ actorId, channelId });

    await write({ text: code });
    await settledOutcomes({ channelId, events: 1 });
    const [asked] = flow.posts(driver);
    expect(asked.person).toBe('42');
    expect(asked.text).toContain('Ana Souza');
    expect(asked.text).toContain('Reply YES');
    expect(await addressOf(identifier)).toBeNull();

    await write({ text: 'Yes' });
    await settledOutcomes({ channelId, events: 2 });
    expect(flow.posts(driver)[1]).toEqual({
      person: '42',
      text: 'Done. This chat is linked to “Ana Souza”.',
    });
    expect(await addressOf(identifier)).toMatchObject({ actor_id: actorId });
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
});

describe('POST /actor-auth/link/channel-code', () => {
  test('answers a code the server keeps only the hash of', async () => {
    const { channelId } = await flow.connect({ driver: telegram });
    const actorId = await createActor();
    const res = await askCode({ actorId, channelId });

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
    const { body } = await askCode({ actorId: await createActor(), channelId });

    const digits = channel.body.config.display_phone_number.replace(/\D/g, '');
    expect(digits).not.toBe('');
    expect(body.url).toBe(`https://wa.me/${digits}?text=${body.code}`);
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
      await tokenOf(await createActor(), [without])
    )
      .post(ROUTE)
      .send(body);
    const operator = await flow.project.admin
      .post(ROUTE)
      .send({ ...body, project_id: flow.project.projectId });

    expect((await testClient.post(ROUTE).send(body)).status).toBe(401);
    expect(lacking.status).toBe(403);
    expect(lacking.body.error.code).toBe('FORBIDDEN');
    expect(operator.status).toBe(403);
    expect(operator.body.error.code).toBe('SERVED_ACTOR_REQUIRED');
  });

  test('takes no other actor’s name', async () => {
    const { channelId } = await flow.connect({ driver: telegram });
    const token = await tokenOf(await createActor());
    const res = await authenticatedTestClient(token)
      .post(ROUTE)
      .send({ channel_id: channelId, actor_id: await createActor() });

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
    const actorId = await createActor();
    const foreign = await askCode({ actorId, channelId });
    const refused = await askCode({ actorId, channelId: disabled });

    expect(foreign.status).toBe(400);
    expect(foreign.body.error.code).toBe('CHANNEL_NOT_FOUND');
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('CHANNEL_NOT_LINKABLE');
  });

  test('is 409 for an actor created for an address', async () => {
    const chat = await startChat();
    await chat.say('hi');
    const { actor_id: actorId } = await addressOf(chat.identifier);
    const res = await askCode({ actorId, channelId: chat.channelId });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ACTOR_MINTED_FOR_ADDRESS');
  });

  test('answers twenty a day to one actor, asked at once or not', async () => {
    const { channelId } = await flow.connect({ driver: telegram });
    const actorId = await createActor();
    const asked = await Promise.all(
      Array.from({ length: 22 }, () => {
        return askCode({ actorId, channelId });
      })
    );
    const limited = asked.filter(({ status }) => {
      return status === 429;
    });

    expect(limited).toHaveLength(2);
    expect(limited[0].body.error.code).toBe('CHANNEL_LINK_CODE_LIMIT');
    expect(
      (await askCode({ actorId: await createActor(), channelId })).status
    ).toBe(201);
    await db.ActorChannelLink.update(
      { createdAt: new Date(Date.now() - 25 * HOUR_MS) },
      { where: { actorId: (await storedLink(actorId)).actorId }, silent: true }
    );
    expect((await askCode({ actorId, channelId })).status).toBe(201);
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
    const chat = await startChat();

    expect(await chat.say('LINK-AAAA-BBBB-CCCC-DDDD')).toEqual([INVALID]);
    expect(await addressOf(chat.identifier)).toBeNull();
    expect(flow.modelRequests).toHaveLength(0);
  });

  test('is read whatever surrounds it, in any case', async () => {
    const chat = await startChat();
    const actorId = await createActor();
    const code = await codeFor({ actorId, channelId: chat.channelId });

    const [asked] = await chat.say(`my code: ${code.toLowerCase()} ok`);
    expect(asked).toContain('Reply YES');
  });

  test('that expired binds nothing', async () => {
    const chat = await startChat();
    const actorId = await createActor();
    const code = await codeFor({ actorId, channelId: chat.channelId });
    await (
      await storedLink(actorId)
    ).update({
      expiresAt: new Date(Date.now() - 1),
    });

    expect(await chat.say(code)).toEqual([INVALID]);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect((await addressOf(chat.identifier)).actor_id).not.toBe(actorId);
  });

  test('works once, whoever sends it again', async () => {
    const chat = await startChat();
    const other = chat.chatOf(nextPerson());
    const actorId = await createActor();
    const code = await codeFor({ actorId, channelId: chat.channelId });
    await chat.say(code);

    expect(await other.say(code)).toEqual([INVALID]);
    await chat.say('yes');
    expect(await chat.say(code)).toEqual([INVALID]);
    expect(await other.say(code)).toEqual([INVALID]);
    expect(await addressOf(other.identifier)).toBeNull();
  });

  test('sent from two addresses at once is taken by one', async () => {
    const chat = await startChat();
    const actorId = await createActor();
    const text = await codeFor({ actorId, channelId: chat.channelId });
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
    const chat = await startChat();
    const sibling = await startChat();
    const foreign = await startChat();
    const other = await db.Project.findOne({
      where: { publicId: flow.project.otherProjectId },
      rejectOnEmpty: true,
    });
    await db.Channel.update(
      { projectId: other.id },
      { where: { publicId: foreign.channelId } }
    );
    const actorId = await createActor();
    const code = await codeFor({ actorId, channelId: chat.channelId });

    expect(await sibling.say(code)).toEqual([INVALID]);
    expect(await foreign.say(code)).toEqual([INVALID]);
    expect((await chat.say(code))[0]).toContain('Reply YES');
  });

  test('is replaced by the actor’s next', async () => {
    const chat = await startChat();
    const actorId = await createActor();
    const { channelId } = chat;
    const first = await codeFor({ actorId, channelId });
    await chat.say(first);
    const second = await codeFor({ actorId, channelId });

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
      const chat = await startChat();
      const own = nextPerson();
      const actorId = await createActor();
      const code = await codeFor({ actorId, channelId: chat.channelId });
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

  test('guessed five times in an hour stops being read from that address', async () => {
    const chat = await startChat();
    const other = chat.chatOf(nextPerson());
    const actorId = await createActor();
    const code = await codeFor({ actorId, channelId: chat.channelId });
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
    const chat = await startChat();
    const actorId = await createActor();
    const code = await codeFor({ actorId, channelId: chat.channelId });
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
    const chat = await startChat();
    const actorId = await createActor();
    const code = await codeFor({ actorId, channelId: chat.channelId });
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
    const chat = await startChat();
    const actorId = await createActor(actor);
    const code = await codeFor({ actorId, channelId: chat.channelId });
    const [question] = await chat.say(code);
    return { ...chat, actorId, question };
  };

  test.each(['yes', 'YES!', ' Sim. ', 'sí', 'Si'])(
    'takes %j for a yes',
    async (word) => {
      const chat = await ask();
      await chat.say(word);

      expect(await addressOf(chat.identifier)).toMatchObject({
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
      expect((await addressOf(chat.identifier)).actor_id).not.toBe(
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
      expect((await addressOf(identifier))?.actor_id).not.toBe(chat.actorId);
    }
    expect((await chat.say('yes'))[0]).toContain('Done.');
  });

  test('is taken for ten minutes', async () => {
    const chat = await ask();
    const link = await storedLink(chat.actorId);
    expect(link.expiresAt.getTime()).toBeLessThanOrEqual(
      Date.now() + 10 * 60 * 1000
    );
    await link.update({ expiresAt: new Date(Date.now() - 1) });

    expect(await chat.say('yes')).toEqual([DECLINED]);
    expect(await addressOf(chat.identifier)).toBeNull();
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
    const chat = await startChat();
    const own = nextPerson();
    const actorId = await createActor();
    const code = await codeFor({ actorId, channelId: chat.channelId });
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
    const link = await storedLink(chat.actorId);
    // Raw, because the model stamps the current time over the column.
    await db.sequelize.query(
      `UPDATE channel_deliveries SET updated_at = now() + interval '1 hour'
       WHERE channel_id = :channelId AND message_key = :key`,
      {
        replacements: {
          channelId: link.channelId,
          key: `inbound:${link.askedInboundId}`,
        },
      }
    );

    expect(await chat.say('yes')).toEqual([DECLINED]);
    expect(await addressOf(chat.identifier)).toBeNull();
  });

  test('says what linking does, and names the account by what its owner knows', async () => {
    const { question } = await ask({
      name: 'Ana Souza',
      external_id: `email:ana.souza${sequence}@example.com`,
    });

    expect(question).toContain('“Ana Souza” (a•••@example.com)');
    expect(question).not.toContain('ana.souza');
    expect(question).toContain('is deleted');
    expect(question).toContain('If you did not ask for this');
  });

  test.each([
    ['email:bia@example.com', 'b•••@example.com', 'bia@'],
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

  test('is in the language of what answers the channel', async () => {
    const { channelId, write } = await flow.connect({
      driver: telegram,
      default: { language: 'pt-BR' },
    });
    const own = nextPerson();
    await write({
      text: await codeFor({ actorId: await createActor(), channelId }),
      person: own,
    });
    await settledOutcomes({ channelId, events: 1 });

    expect(flow.posts(telegram)[0].text).toContain('Responda SIM');
  });
});

describe('an address', () => {
  const bind = async (identifier: string, actorId: string) => {
    return flow.project.post('/api/v1/addresses', {
      project_id: flow.project.projectId,
      identifier,
      actor_id: actorId,
    });
  };

  test('bound to another actor is never moved, and the answer names nobody', async () => {
    const chat = await startChat();
    const holder = await createActor({ name: 'Holder Person' });
    await bind(chat.identifier, holder);
    const actorId = await createActor({ name: 'Asking Person' });
    const code = await codeFor({ actorId, channelId: chat.channelId });

    expect(await chat.say(code)).toEqual([HELD]);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect((await addressOf(chat.identifier)).actor_id).toBe(holder);
    expect(await chat.say(code)).toEqual([INVALID]);
  });

  test('bound to another actor while its person was asked is not moved', async () => {
    const chat = await startChat();
    const actorId = await createActor();
    await chat.say(await codeFor({ actorId, channelId: chat.channelId }));
    const holder = await createActor();
    await bind(chat.identifier, holder);

    expect(await chat.say('yes')).toEqual([HELD]);
    expect((await addressOf(chat.identifier)).actor_id).toBe(holder);
  });

  test('already the actor’s own is told so, and its conversation kept', async () => {
    const chat = await startChat();
    const actorId = await createActor({ name: 'Ana' });
    await bind(chat.identifier, actorId);
    await chat.say('hello');
    const session = await sessionOf({ channelId: chat.channelId });
    const code = await codeFor({ actorId, channelId: chat.channelId });

    expect(await chat.say(code)).toEqual([
      'This chat is already linked to “Ana”.',
    ]);
    expect(await statusOf(`/api/v1/sessions/${session.publicId}`)).toBe(200);
  });

  test('is bound to no actor deleted before the yes', async () => {
    const chat = await startChat();
    const actorId = await createActor();
    await chat.say(await codeFor({ actorId, channelId: chat.channelId }));
    expect(
      (await flow.project.admin.delete(`/api/v1/actors/${actorId}`)).status
    ).toBeLessThan(300);

    // The question went with the actor, so the yes answers nothing.
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect((await addressOf(chat.identifier)).actor_id).not.toBe(actorId);
  });

  test('is asked about no actor deleted before the code was sent', async () => {
    const chat = await startChat();
    const actorId = await createActor();
    const code = await codeFor({ actorId, channelId: chat.channelId });
    await flow.project.admin.delete(`/api/v1/actors/${actorId}`);

    expect(await chat.say(code)).toEqual([INVALID]);
  });

  test('keeps nothing of the actor created for it, and its own action', async () => {
    const chat = await startChat();
    await chat.say('hello');
    const before = await addressOf(chat.identifier);
    await flow.project.admin
      .patch(`/api/v1/addresses/${before.id}`)
      .send({ display_name: 'VIP' });
    const session = await sessionOf({ channelId: chat.channelId });
    const memoryStore = await statusOf(`/api/v1/actors/${before.actor_id}`);
    expect(memoryStore).toBe(200);
    const actorId = await createActor();
    await chat.say(await codeFor({ actorId, channelId: chat.channelId }));
    expect(await statusOf(`/api/v1/sessions/${session.publicId}`)).toBe(200);
    await chat.say('yes');

    expect(await addressOf(chat.identifier)).toMatchObject({
      id: before.id,
      actor_id: actorId,
      display_name: 'VIP',
    });
    expect(await statusOf(`/api/v1/sessions/${session.publicId}`)).toBe(404);
    expect(await statusOf(`/api/v1/actors/${before.actor_id}`)).toBe(404);
  });

  test('is linked whole when the process fails between the bind and the erasure', async () => {
    const chat = await startChat();
    await chat.say('hello');
    const minted = (await addressOf(chat.identifier)).actor_id;
    const actorId = await createActor({ name: 'Ana' });
    await chat.say(await codeFor({ actorId, channelId: chat.channelId }));
    const destroy = jest
      .spyOn(db.ChannelConversation, 'destroy')
      .mockRejectedValueOnce(new Error('the database went away'));
    try {
      expect(await chat.say('yes')).toEqual([
        'Done. This chat is linked to “Ana”.',
      ]);
    } finally {
      destroy.mockRestore();
    }

    expect((await addressOf(chat.identifier)).actor_id).toBe(actorId);
    expect(await statusOf(`/api/v1/actors/${minted}`)).toBe(404);
  });

  test('released by its operator before the erasure ended is not told it is linked', async () => {
    const chat = await startChat();
    await chat.say('hello');
    const actorId = await createActor();
    await chat.say(await codeFor({ actorId, channelId: chat.channelId }));
    const destroy = jest
      .spyOn(db.ChannelConversation, 'destroy')
      .mockImplementationOnce(async () => {
        await db.Address.update(
          { actorId: null, actorBound: false },
          { where: { identifier: chat.identifier } }
        );
        throw new Error('the database went away');
      });
    try {
      expect(await chat.say('yes')).toEqual([DECLINED]);
    } finally {
      destroy.mockRestore();
    }

    expect((await addressOf(chat.identifier)).actor_id).toBeNull();
  });

  test('unlinked is released: the next message is a stranger’s, and the account keeps its own', async () => {
    const chat = await startChat();
    const actorId = await createActor();
    await chat.say(await codeFor({ actorId, channelId: chat.channelId }));
    await chat.say('yes');
    const { id } = await addressOf(chat.identifier);
    const res = await flow.project.admin
      .patch(`/api/v1/addresses/${id}`)
      .send({ actor_id: null });
    expect(res.body.actor_id).toBeNull();
    await chat.say('hello');

    const after = (await addressOf(chat.identifier)).actor_id;
    expect(after).not.toBe(actorId);
    expect(after).not.toBeNull();
    expect(await statusOf(`/api/v1/actors/${actorId}`)).toBe(200);
    // Released, it links again.
    const code = await codeFor({
      actorId: await createActor(),
      channelId: chat.channelId,
    });
    expect((await chat.say(code))[0]).toContain('Reply YES');
  });
});

test('codes and guesses are purged after two days', async () => {
  const chat = await startChat();
  await askCode({ actorId: await createActor(), channelId: chat.channelId });
  await chat.say('LINK-AAAA-BBBB-CCCC-DDDD');
  await purgeChannelLinks();
  expect(await db.ActorChannelLink.count()).toBeGreaterThan(0);
  expect(await db.ChannelLinkGuess.count()).toBeGreaterThan(0);

  await purgeChannelLinks({ now: new Date(Date.now() + 49 * HOUR_MS) });
  expect(await db.ActorChannelLink.count()).toBe(0);
  expect(await db.ChannelLinkGuess.count()).toBe(0);
});
