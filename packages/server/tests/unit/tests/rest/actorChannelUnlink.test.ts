import { db } from 'src/db';
import { purgeChannelLinks } from 'src/lib/channelLinks';
import { purgeUnlinkQuestions } from 'src/lib/channelUnlinking';
import { UNLINK_WORDS } from 'src/lib/channelUnlinkWord';

import { sendHook, sessionOf } from '../../fixtures/channels/channelFlow';
import { erasuresDone } from '../../fixtures/channels/erasures';
import { KIND_DRIVERS } from '../../fixtures/channels/kindDrivers';
import {
  INVALID,
  nextPerson,
  startLinkFlow,
  telegram,
} from '../../fixtures/channels/linkFlow';
import { createPlaybookCase } from '../../fixtures/playbookCase';
import { collect, manual } from '../../fixtures/playbooks';
import { pollUntil } from '../../fixtures/poll';

/**
 * Unlinking a chat from the chat: the linked person writes the word, the chat
 * says what goes and what stays, and their yes there releases the address.
 */

const HOUR_MS = 60 * 60 * 1000;
const LINKED =
  'Done. This chat is linked to “Ana”. To unlink it, write UNLINK here.';
const QUESTION =
  'Unlink this contact from “Ana”?\n\nWhat was said in this contact’s chats with this business is deleted. The cases and everything saved stay in the account, and you will not see it here anymore. Your next message starts from scratch, as a new contact’s.\n\nReply YES within 10 minutes to unlink it. Any other answer unlinks nothing.';
const UNLINKED =
  'Done. This chat is not linked to any account. Whatever you write from now on is from a new contact.';
const KEPT =
  'Nothing was unlinked. To unlink this chat, write UNLINK and then reply YES.';
const GONE = 'This chat is not linked to that account, so nothing changed.';
const GROUP_MENTION = {
  chat: { id: -900, type: 'group' },
  entities: [{ type: 'mention' }],
};

let link: Awaited<ReturnType<typeof startLinkFlow>>;
let flow: typeof link.flow;
let playbookId: string;

beforeAll(async () => {
  link = await startLinkFlow({ prefix: 'chunlink' });
  flow = link.flow;
  playbookId = await flow.project.post('/api/v1/playbooks', {
    project_id: flow.project.projectId,
    name: 'chunlink',
    policy_ids: [link.linkPolicy],
    definition: { nodes: [collect('intake', [manual('goal')])] },
  });
});

afterAll(async () => {
  await link.stop();
});

beforeEach(() => {
  flow.reset();
});

/** A Telegram chat its person linked to an account named Ana. */
const linkedChat = async (args: { person?: number } = {}) => {
  const chat = await link.startChat(args);
  const actorId = await link.createActor({ name: 'Ana' });
  await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));
  expect(await chat.say('yes')).toEqual([LINKED]);
  return { ...chat, actorId, person: Number(chat.identifier.split(':')[2]) };
};

const actorOf = async (identifier: string): Promise<string | null> => {
  return (await link.addressOf(identifier)).actor_id;
};

const patchActor = async (args: {
  identifier: string;
  actorId: string | null;
}): Promise<void> => {
  const { id } = await link.addressOf(args.identifier);
  const res = await flow.project.admin
    .patch(`/api/v1/addresses/${id}`)
    .send({ actor_id: args.actorId });
  expect(res.status).toBe(200);
};

describe.each(KIND_DRIVERS)('a linked $kind chat', (driver) => {
  /** The chat of one person, linked, with what it reads back to each message. */
  const connected = async () => {
    const { account, channelId, write } = await flow.connect({ driver });
    const person = nextPerson();
    const say = async (text: string, sentAt?: number): Promise<string[]> => {
      const before = flow.posts(driver).length;
      await link.settling({
        channelId,
        send: () => {
          return write({
            text,
            person,
            ...(sentAt !== undefined && { sentAt }),
          });
        },
      });
      return flow
        .posts(driver)
        .slice(before)
        .map((post) => {
          expect(post.person).toBe(String(person));
          return post.text;
        });
    };
    const actorId = await link.createActor({ name: 'Ana' });
    await say(await link.codeFor({ actorId, channelId }));
    expect(await say('yes')).toEqual([LINKED]);
    const identifier = driver.identifier({ account, person });
    return { actorId, channelId, identifier, say };
  };

  test('is unlinked by its person: the account keeps its own, and the next message is a new contact’s', async () => {
    const chat = await connected();
    const { body: ownCase } = await createPlaybookCase({
      client: flow.project.admin,
      playbookId,
      body: { subject: chat.identifier, actor_id: chat.actorId },
    });
    await chat.say('hello there');
    const session = await sessionOf({ channelId: chat.channelId });
    flow.reset();

    expect(await chat.say(UNLINK_WORDS.en)).toEqual([QUESTION]);
    expect(await actorOf(chat.identifier)).toBe(chat.actorId);
    expect(await chat.say('yes')).toEqual([UNLINKED]);
    expect(await actorOf(chat.identifier)).toBeNull();
    expect(flow.modelRequests).toHaveLength(0);
    await erasuresDone();

    expect(await link.statusOf(`/api/v1/sessions/${session.publicId}`)).toBe(
      404
    );
    expect(await link.statusOf(`/api/v1/actors/${chat.actorId}`)).toBe(200);
    const kept = await flow.project.admin.get(
      `/api/v1/playbook-cases/${ownCase.id}`
    );
    expect(kept.status).toBe(200);
    expect(kept.body.actor_id).toBe(chat.actorId);
    expect(await chat.say('hi')).toEqual(['You said: hi']);
    expect(JSON.stringify(flow.modelRequests)).not.toContain('hello there');
    const after = await actorOf(chat.identifier);
    expect(after).not.toBeNull();
    expect(after).not.toBe(chat.actorId);
  });

  test('takes no yes written before the question, however late it arrives', async () => {
    const chat = await connected();
    await chat.say(UNLINK_WORDS.en);

    expect(await chat.say('yes', Date.now() - 60_000)).toEqual([KEPT]);
    expect(await actorOf(chat.identifier)).toBe(chat.actorId);
  });
});

describe('the request', () => {
  test.each(['unlink', ' Unlink! ', 'DESVINCULAR', 'desvincular.'])(
    'is %j, whatever its case and what surrounds it',
    async (text) => {
      const chat = await linkedChat();

      expect(await chat.say(text)).toEqual([QUESTION]);
    }
  );

  test.each([
    'unlink my card',
    'how do I unlink?',
    'unlinked',
    'please unlink',
    'UN LINK',
    'desvincular meu cartão',
  ])('is not %j, which the agent reads', async (text) => {
    const chat = await linkedChat();

    expect(await chat.say(text)).toEqual([`You said: ${text}`]);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect(await actorOf(chat.identifier)).toBe(chat.actorId);
  });

  test('from a chat linked to no account reaches the agent', async () => {
    const chat = await link.startChat();

    expect(await chat.say('UNLINK')).toEqual(['You said: UNLINK']);
    expect(await chat.say('UNLINK')).toEqual(['You said: UNLINK']);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
  });

  test('in a group asks nothing, though the group is bound to an account', async () => {
    const chat = await linkedChat();
    const holder = await link.createActor();
    const identifier = 'telegram:group:-900';
    await flow.project.post('/api/v1/addresses', {
      project_id: flow.project.projectId,
      identifier,
      actor_id: holder,
    });
    const say = (text: string) => {
      return chat.sayRaw({ text, person: chat.person, fields: GROUP_MENTION });
    };

    expect((await say('UNLINK')).texts).toEqual(['You said: UNLINK']);
    expect((await say('yes')).texts).toEqual(['You said: yes']);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect(await actorOf(identifier)).toBe(holder);
    expect(await actorOf(chat.identifier)).toBe(chat.actorId);
  });

  test('is told by every line that says the chat is linked', async () => {
    const chat = await linkedChat();
    const { channelId } = chat;
    const own = await link.codeFor({ actorId: chat.actorId, channelId });
    const foreign = await link.codeFor({
      actorId: await link.createActor(),
      channelId,
    });

    expect(await chat.say(own)).toEqual([
      'This chat is already linked to “Ana”. To unlink it, write UNLINK here.',
    ]);
    expect(await chat.say(foreign)).toEqual([
      'This chat is already linked to another account, so nothing changed. To unlink it, write UNLINK here. Then ask the app for a new code.',
    ]);
  });

  test.each([
    { language: 'pt-BR', word: 'DESVINCULAR', yes: 'SIM' },
    { language: 'es', word: 'DESVINCULAR', yes: 'SÍ' },
  ])('is told and answered in $language', async ({ language, word, yes }) => {
    const { account, channelId, write } = await flow.connect({
      driver: telegram,
      default: { language },
    });
    const person = nextPerson();
    const actorId = await link.createActor({ name: 'Ana' });
    const code = await link.codeFor({ actorId, channelId });
    for (const text of [code, yes, word, yes]) {
      await link.settling({
        channelId,
        send: () => {
          return write({ text, person });
        },
      });
    }

    const [, linked, question, unlinked] = flow.posts(telegram);
    expect(linked.text).toContain(`${word} `);
    expect(question.text).toContain(yes);
    expect(question.text).toContain('10 minutos');
    expect(unlinked.text).not.toMatch(/Done|linked/);
    const identifier = telegram.identifier({ account, person });
    expect(await actorOf(identifier)).toBeNull();
  });
});

/** How many connections wait for a row another holds. */
const lockWaiters = async (): Promise<number> => {
  const [[{ waiting }]] = (await db.sequelize.query(
    `SELECT count(*)::int AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`
  )) as [[{ waiting: number }], unknown];
  return waiting;
};

test('the word waits for the account without holding the address, which work on the account locks after it', async () => {
  const chat = await linkedChat();
  const { id } = await link.addressOf(chat.identifier);
  const transaction = await db.sequelize.transaction();
  const lock = transaction.LOCK.UPDATE;
  let asked: Promise<string[]> | null = null;
  try {
    const publicId = chat.actorId;
    await db.Actor.findOne({ where: { publicId }, lock, transaction });
    asked = chat.say('UNLINK');
    await pollUntil({
      read: lockWaiters,
      done: (waiting) => {
        return waiting > 0;
      },
    });
    const address = await db.Address.findOne({
      where: { publicId: id },
      lock,
      skipLocked: true,
      transaction,
    });
    expect(address).not.toBeNull();
  } finally {
    await transaction.rollback();
    await asked;
  }
  expect(await asked).toEqual([QUESTION]);
});

describe('the language', () => {
  /** A chat of an English channel, linked by an app that stated Portuguese. */
  const linkedInPortuguese = async () => {
    const chat = await link.startChat({ language: 'en' });
    const { channelId } = chat;
    const actorId = await link.createActor({ name: 'Ana' });
    await chat.say(
      await link.codeFor({ actorId, channelId, language: 'pt-BR' })
    );
    expect(await chat.say('sim')).toEqual([
      'Pronto. Esta conversa está vinculada a “Ana”. Para desvincular, escreva DESVINCULAR aqui.',
    ]);
    return chat;
  };

  test('is the one the app stated for the link', async () => {
    const chat = await linkedInPortuguese();

    const [question] = await chat.say('DESVINCULAR');
    expect(question).toMatch(/^Desvincular este contato de “Ana”\?/);
    expect(await chat.say('não')).toEqual([
      'Nada foi desvinculado. Para desvincular esta conversa, escreva DESVINCULAR e depois responda SIM.',
    ]);
    await chat.say('DESVINCULAR');
    expect((await chat.say('sim'))[0]).toMatch(/^Pronto\. Esta conversa não/);
  });

  test('is the channel’s once the link’s request is purged', async () => {
    const chat = await linkedInPortuguese();
    await purgeChannelLinks({ now: new Date(Date.now() + 49 * HOUR_MS) });

    expect(await chat.say('DESVINCULAR')).toEqual([QUESTION]);
    expect(await chat.say('sim')).toEqual([UNLINKED]);
  });

  test('is the channel’s for an address another account was given since', async () => {
    const chat = await linkedInPortuguese();
    const actorId = await link.createActor({ name: 'Ana' });
    await patchActor({ identifier: chat.identifier, actorId });

    expect(await chat.say('DESVINCULAR')).toEqual([QUESTION]);
  });
});

describe('the confirmation', () => {
  const ask = async () => {
    const chat = await linkedChat();
    expect(await chat.say('UNLINK')).toEqual([QUESTION]);
    return chat;
  };

  const questionOf = async (identifier: string) => {
    const address = await db.Address.findOne({
      where: { identifier },
      rejectOnEmpty: true,
    });
    return db.ChannelUnlinkQuestion.findOne({
      where: { addressId: address.id as number },
      rejectOnEmpty: true,
    });
  };

  const expire = async (identifier: string): Promise<void> => {
    await (
      await questionOf(identifier)
    ).update({ expiresAt: new Date(Date.now() - 1) });
  };

  test.each(['no', 'yes please', 'ok', '?'])(
    'unlinks nothing on %j, nor on a yes after it',
    async (text) => {
      const chat = await ask();

      expect(await chat.say(text)).toEqual([KEPT]);
      expect(await chat.say('yes')).toEqual(['You said: yes']);
      expect(await actorOf(chat.identifier)).toBe(chat.actorId);
    }
  );

  test('is taken from its own address and channel only', async () => {
    const chat = await ask();
    const other = await linkedChat();
    const sibling = await link.startChat({ person: chat.person });
    const inGroup = await chat.sayRaw({
      text: 'yes',
      person: chat.person,
      fields: GROUP_MENTION,
    });

    expect(inGroup.texts).toEqual(['You said: yes']);
    expect(await other.say('yes')).toEqual(['You said: yes']);
    expect(await sibling.say('yes')).toEqual(['You said: yes']);
    expect(await actorOf(chat.identifier)).toBe(chat.actorId);
    expect(await actorOf(other.identifier)).toBe(other.actorId);
    expect(await chat.say('yes')).toEqual([UNLINKED]);
  });

  test('releases the person’s chats on every channel', async () => {
    const chat = await linkedChat();
    const sibling = await link.startChat({ person: chat.person });
    await sibling.say('hello there');
    const session = await sessionOf({ channelId: sibling.channelId });
    await chat.say('UNLINK');
    await chat.say('yes');
    await erasuresDone();

    expect(await link.statusOf(`/api/v1/sessions/${session.publicId}`)).toBe(
      404
    );
    await sibling.say('hi');
    expect(await actorOf(chat.identifier)).not.toBe(chat.actorId);
  });

  test('is taken for ten minutes', async () => {
    const chat = await ask();
    const { expiresAt } = await questionOf(chat.identifier);
    expect(expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + HOUR_MS / 6);
    await expire(chat.identifier);

    expect(await chat.say('yes')).toEqual([KEPT]);
    expect(await actorOf(chat.identifier)).toBe(chat.actorId);
  });

  test('left past its time gives the next message to the agent', async () => {
    const chat = await ask();
    await expire(chat.identifier);

    expect(await chat.say('hello')).toEqual(['You said: hello']);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
  });

  test('asked again is one question, which one yes ends', async () => {
    const chat = await ask();

    expect(await chat.say('UNLINK')).toEqual([QUESTION]);
    expect(await chat.say('yes')).toEqual([UNLINKED]);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
  });

  test('is over once a code is sent', async () => {
    const chat = await ask();

    expect(await chat.say('LINK-AAAA-BBBB-CCCC-DDDD')).toEqual([INVALID]);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    expect(await actorOf(chat.identifier)).toBe(chat.actorId);
  });

  test('unlinks no account the address was given meanwhile', async () => {
    const chat = await ask();
    const next = await link.createActor();
    await patchActor({ identifier: chat.identifier, actorId: next });

    expect(await chat.say('yes')).toEqual([GONE]);
    expect(await actorOf(chat.identifier)).toBe(next);
  });

  test('changes nothing on an address released meanwhile', async () => {
    const chat = await ask();
    await patchActor({ identifier: chat.identifier, actorId: null });

    expect(await chat.say('yes')).toEqual([GONE]);
    expect(await actorOf(chat.identifier)).toBeNull();
  });

  test('is not a yes the agent already read, told again as another event', async () => {
    const chat = await linkedChat();
    const { channelId } = chat;
    const request = await telegram.message({
      account: chat.account,
      channelId,
      id: 990_001,
      person: chat.person,
      text: 'yes',
    });
    const send = (body: string) => {
      return link.settling({
        channelId,
        send: () => {
          return sendHook({ ...request, body });
        },
      });
    };
    await send(request.body);
    await chat.say('UNLINK');
    const body = JSON.parse(request.body);
    body.update_id = 990_002;
    body.message.date = Math.floor(Date.now() / 1000);
    const [outcome] = await send(JSON.stringify(body));

    expect(outcome.reason).toBe('duplicate');
    expect(await actorOf(chat.identifier)).toBe(chat.actorId);
    expect(await chat.say('yes')).toEqual([UNLINKED]);
  });

  test('unlinks whole or not at all when the process fails while it releases', async () => {
    const chat = await linkedChat();
    await chat.say('hello there');
    const session = await sessionOf({ channelId: chat.channelId });
    await chat.say('UNLINK');
    const write = db.ChannelDelivery.bulkCreate.bind(db.ChannelDelivery);
    const left: Array<string | null> = [];
    const create = jest
      .spyOn(db.ChannelDelivery, 'bulkCreate')
      .mockRejectedValueOnce(new Error('the database went away'))
      .mockImplementationOnce(async (...args) => {
        // What the failed attempt left, read outside the next one.
        left.push(await actorOf(chat.identifier));
        return write(...args);
      });
    try {
      expect(await chat.say('yes')).toEqual([UNLINKED]);
    } finally {
      create.mockRestore();
    }
    await erasuresDone();

    expect(left).toEqual([chat.actorId]);
    expect(await actorOf(chat.identifier)).toBeNull();
    expect(await link.statusOf(`/api/v1/sessions/${session.publicId}`)).toBe(
      404
    );
  });

  test('lets the chat link again, and unlink again', async () => {
    const chat = await ask();
    await chat.say('yes');
    const actorId = await link.createActor({ name: 'Ana' });
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));

    expect(await chat.say('yes')).toEqual([LINKED]);
    expect(await actorOf(chat.identifier)).toBe(actorId);
    await chat.say('UNLINK');
    expect(await chat.say('yes')).toEqual([UNLINKED]);
  });

  test('goes with the account it names', async () => {
    const chat = await ask();
    await flow.project.admin.delete(`/api/v1/actors/${chat.actorId}`);

    expect(await chat.say('yes')).toEqual(['You said: yes']);
  });

  test('nobody answered is purged after two days', async () => {
    const chat = await ask();
    await purgeUnlinkQuestions();
    await questionOf(chat.identifier);

    await purgeUnlinkQuestions({ now: new Date(Date.now() + 49 * HOUR_MS) });
    expect(await db.ChannelUnlinkQuestion.count()).toBe(0);
  });
});
