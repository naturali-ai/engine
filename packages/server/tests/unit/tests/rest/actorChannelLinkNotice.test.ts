import { db } from 'src/db';
import { DELIVERY_URL_ENV } from 'src/lib/actorSignInCodeSettings';
import { linkNoticeQueue } from 'src/lib/channelQueueNames';
import { channelDefinition } from 'src/lib/channelRegistry';

import { joinActors } from '../../fixtures/actorUnions';
import { settledOutcomes } from '../../fixtures/channels/channelFlow';
import {
  KIND_DRIVERS,
  type KindDriver,
} from '../../fixtures/channels/kindDrivers';
import {
  DECLINED,
  nextPerson,
  startLinkFlow,
  telegram,
} from '../../fixtures/channels/linkFlow';
import { startHoldings } from '../../fixtures/channels/linkHoldings';
import {
  DELIVERY_SECRET,
  startCodeReceiver,
} from '../../fixtures/codeReceiver';
import { holdsThroughout, pollUntil } from '../../fixtures/poll';

/** The email an account's owner gets when a chat is linked to it. */

const DELIVERY_SECRET_ENV =
  'NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_SECRET';
const PROJECT = 'Acme Health';

let link: Awaited<ReturnType<typeof startLinkFlow>>;
let flow: typeof link.flow;
let receiver: Awaited<ReturnType<typeof startCodeReceiver>>;

beforeAll(async () => {
  receiver = await startCodeReceiver();
  link = await startLinkFlow({ prefix: 'chlinkmail' });
  flow = link.flow;
  await db.Project.update(
    { name: PROJECT },
    { where: { publicId: flow.project.projectId } }
  );
});

afterAll(async () => {
  await link.stop();
  await receiver.close();
  delete process.env[DELIVERY_URL_ENV];
  delete process.env[DELIVERY_SECRET_ENV];
});

beforeEach(() => {
  flow.reset();
  receiver.state.deliveries.length = 0;
  receiver.state.status = 200;
  process.env[DELIVERY_URL_ENV] = receiver.url;
  process.env[DELIVERY_SECRET_ENV] = DELIVERY_SECRET;
});

const queued = () => {
  return db.QueueItem.findAll({ where: { queue: linkNoticeQueue.name } });
};

/** Waits until no notice is left to send, and answers those received. */
const sentNotices = async () => {
  await pollUntil({
    read: queued,
    done: (items) => {
      return items.length === 0;
    },
  });
  return receiver.notices();
};

const newEmail = (): string => {
  return `owner${nextPerson()}@example.com`;
};

/** An account linked by a yes from a chat with a Telegram bot of its own. */
const linkedChat = async (actor: Record<string, unknown>) => {
  const chat = await link.startChat();
  const actorId = await link.createActor(actor);
  await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));
  const [told] = await chat.say('yes');
  return { ...chat, actorId, told };
};

const linkFrom = async (args: {
  driver: KindDriver;
  person: number;
  email: string;
  /** The channel's. */
  language?: string;
  appLanguage?: string;
}) => {
  const { driver, person } = args;
  const { account, channelId, write } = await flow.connect({
    driver,
    default: args.language ? { language: args.language } : {},
  });
  const actorId = await link.createActor({
    name: 'Ana Souza',
    external_id: `email:${args.email}`,
  });
  const code = await link.codeFor({
    actorId,
    channelId,
    language: args.appLanguage,
  });
  await write({ text: code, person });
  await settledOutcomes({ channelId, events: 1 });
  await write({ text: 'yes', person });
  await settledOutcomes({ channelId, events: 2 });
  const identifier = driver.identifier({ account, person });
  expect(await link.addressOf(identifier)).toMatchObject({ actor_id: actorId });
  return { code, identifier };
};

describe.each(KIND_DRIVERS)('a $kind chat', (driver) => {
  test('linked to an account emails its address once, naming the channel and a masked contact', async () => {
    const person = 551198880000 + nextPerson();
    const email = newEmail();
    const { code, identifier } = await linkFrom({ driver, person, email });

    const notices = await sentNotices();
    expect(notices).toHaveLength(1);
    const [{ body, signed }] = notices;
    const contact = `•••${String(person).slice(-4)}`;
    const { title } = channelDefinition(driver.kind);
    expect(signed).toBe(true);
    expect(body).toEqual({
      email,
      purpose: 'channel_linked',
      project_id: flow.project.projectId,
      language: null,
      subject: `A contact on ${title} was linked to your ${PROJECT} account`,
      text: expect.stringContaining(`The contact ${contact} on ${title}`),
      channel: driver.kind,
      contact,
      linked_at: expect.any(String),
    });
    const sent = JSON.stringify(body);
    expect(sent).not.toContain(code);
    expect(sent).not.toContain(String(person));
    expect(sent).not.toContain(identifier);
  });
});

describe('the notice', () => {
  test('says what was linked, what it opens and how to undo it', async () => {
    const person = 5511988887777;
    await linkFrom({ driver: telegram, person, email: newEmail() });

    const [{ body }] = await sentNotices();
    const at = new Intl.DateTimeFormat('en', {
      dateStyle: 'long',
      timeStyle: 'short',
      timeZone: 'UTC',
    }).format(new Date(body.linked_at));
    expect(body.text).toBe(
      [
        `The contact •••7777 on Telegram was linked to your Acme Health account on ${at} (UTC).`,
        'Whoever writes from that contact sees the cases of your account, and whoever uses your account reads what is written there.',
        'If this was you, there is nothing to do. To undo it later, send only the word UNLINK in a direct message from that contact.',
        'If it was not you, unlink it now: open the app where you use this account, find this contact among the linked ones and unlink it. If you do not find it, ask Acme Health to unlink it.',
        'Linking a contact takes a code that only your signed-in account gets. Never send yours to anyone.',
      ].join('\n\n')
    );
  });

  test('never shows a short contact whole', async () => {
    await linkFrom({ driver: telegram, person: 42, email: newEmail() });

    const [{ body }] = await sentNotices();
    expect(body.contact).toBe('•••2');
  });

  test.each([
    {
      language: 'pt-BR',
      subject:
        'Um contato no Telegram foi vinculado à sua conta em Acme Health',
      undo: 'Se não foi você, desvincule agora',
      later:
        'Se foi você, não precisa fazer nada. Para desfazer depois, envie só a palavra DESVINCULAR em uma mensagem direta por esse contato.',
    },
    {
      language: 'es',
      subject: 'Se vinculó un contacto en Telegram a tu cuenta en Acme Health',
      undo: 'Si no fuiste tú, desvincúlalo ahora',
      later:
        'Si fuiste tú, no tienes que hacer nada. Para deshacerlo después, envía solo la palabra DESVINCULAR en un mensaje directo desde ese contacto.',
    },
  ])('is in the language of the chat: $language', async (expected) => {
    const { language, later, subject, undo } = expected;
    await linkFrom({
      driver: telegram,
      person: nextPerson(),
      email: newEmail(),
      language,
    });

    const [{ body }] = await sentNotices();
    expect(body).toMatchObject({ language, subject });
    expect(body.text).toContain(undo);
    expect(body.text.split('\n\n')[2]).toBe(later);
  });

  test('is in the language the app stated, whatever the channel’s', async () => {
    await linkFrom({
      driver: telegram,
      person: nextPerson(),
      email: newEmail(),
      language: 'en',
      appLanguage: 'pt-BR',
    });

    const [{ body }] = await sentNotices();
    expect(body.language).toBe('pt-BR');
    expect(body.subject).toContain('foi vinculado à sua conta');
  });

  test('goes to the address the account proved, never to one in its name', async () => {
    const email = newEmail();
    await linkedChat({
      name: 'email:victim@example.org',
      external_id: `email:${email}`,
    });

    const notices = await sentNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0].body.email).toBe(email);
    expect(JSON.stringify(notices)).not.toContain('victim@');
  });

  test.each([{}, { external_id: 'google:1234' }])(
    'is sent to nobody for an account with no proven email, which links as usual: %j',
    async (identity) => {
      const chat = await linkedChat({
        name: 'victim@example.org',
        ...identity,
      });

      expect(chat.told).toContain('Done.');
      expect(await link.addressOf(chat.identifier)).toMatchObject({
        actor_id: chat.actorId,
      });
      expect(await sentNotices()).toEqual([]);
    }
  );

  test('is not sent for a chat that links nothing', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor({
      external_id: `email:${newEmail()}`,
    });
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));

    expect(await chat.say('no')).toEqual([DECLINED]);
    expect(await queued()).toEqual([]);
    expect(receiver.notices()).toEqual([]);
  });

  test('is not sent when the cases of the chat cannot be moved', async () => {
    const holdings = await startHoldings(link);
    const chat = await link.startChat();
    await chat.say('hello');
    const { actor_id: contact } = await link.addressOf(chat.identifier);
    await holdings.openCase(contact);
    await holdings.nameInPolicy(contact);
    const actorId = await link.createActor({
      external_id: `email:${newEmail()}`,
    });
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));

    expect((await chat.say('yes'))[0]).toContain('could not be linked');
    expect(await queued()).toEqual([]);
    expect(receiver.notices()).toEqual([]);
  });

  test('is sent once for a chat asked again, on the yes that links it', async () => {
    const holdings = await startHoldings(link);
    const chat = await link.startChat();
    await chat.say('hello');
    const { actor_id: contact } = await link.addressOf(chat.identifier);
    const actorId = await link.createActor({
      external_id: `email:${newEmail()}`,
    });
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));
    await holdings.openCase(contact);

    expect((await chat.say('yes'))[0]).toContain('Link this contact');
    expect(await queued()).toEqual([]);
    expect((await chat.say('yes'))[0]).toContain('Done.');
    expect(await sentNotices()).toHaveLength(1);
  });

  test('the URL does not take is sent again as it was, and the link stands meanwhile', async () => {
    receiver.state.status = 500;
    const chat = await linkedChat({ external_id: `email:${newEmail()}` });

    expect(chat.told).toContain('Done.');
    expect(await link.addressOf(chat.identifier)).toMatchObject({
      actor_id: chat.actorId,
    });
    const [refused] = await pollUntil({
      read: queued,
      done: ([item]) => {
        return Boolean(item?.error);
      },
    });
    expect(refused.error).toEqual({
      code: 'ACTOR_SIGN_IN_CODE_DELIVERY_FAILED',
      message:
        'The notice of a linked chat could not be handed to the delivery URL: HTTP 500',
    });
    receiver.state.status = 200;
    const [first, second, ...rest] = await sentNotices();
    expect(second).toEqual(first);
    expect(rest).toEqual([]);
  });

  test('refused on its last attempt is given up with why, and the link stands', async () => {
    receiver.state.status = 500;
    const chat = await linkedChat({ external_id: `email:${newEmail()}` });
    const [refused] = await pollUntil({
      read: queued,
      done: ([item]) => {
        return Boolean(item?.error);
      },
    });
    await refused.update({
      failures: linkNoticeQueue.attempts - 1,
      availableAt: new Date(),
    });
    const [failed] = await pollUntil({
      read: queued,
      done: ([item]) => {
        return Boolean(item?.failedAt);
      },
    });

    expect(failed.error?.code).toBe('ACTOR_SIGN_IN_CODE_DELIVERY_FAILED');
    expect(receiver.notices()).toHaveLength(2);
    expect(await link.addressOf(chat.identifier)).toMatchObject({
      actor_id: chat.actorId,
    });
    await failed.destroy();
  });

  test('is sent once when the process fails while it binds', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor({
      external_id: `email:${newEmail()}`,
    });
    await chat.say(await link.codeFor({ actorId, channelId: chat.channelId }));
    // The answer is written after the notice, in the same transaction.
    const create = jest
      .spyOn(db.ChannelDelivery, 'bulkCreate')
      .mockRejectedValueOnce(new Error('the database went away'));
    try {
      expect((await chat.say('yes'))[0]).toContain('Done.');
    } finally {
      create.mockRestore();
    }

    expect(await sentNotices()).toHaveLength(1);
  });

  test('is dropped where the deployment has no delivery URL, and the chat links', async () => {
    delete process.env[DELIVERY_URL_ENV];
    const chat = await linkedChat({ external_id: `email:${newEmail()}` });

    expect(chat.told).toContain('Done.');
    await sentNotices();
    process.env[DELIVERY_URL_ENV] = receiver.url;
    await holdsThroughout({
      read: receiver.notices,
      check: (notices) => {
        expect(notices).toEqual([]);
      },
    });
  });

  test('of an account deleted before it is sent goes nowhere', async () => {
    receiver.state.status = 500;
    const chat = await linkedChat({ external_id: `email:${newEmail()}` });
    await pollUntil({
      read: queued,
      done: ([item]) => {
        return Boolean(item?.error);
      },
    });
    await flow.project.admin.delete(`/api/v1/actors/${chat.actorId}`);

    expect(await sentNotices()).toHaveLength(1);
  });
});

test('a notice waiting as its account is joined into another still reaches the owner', async () => {
  receiver.state.status = 500;
  const email = newEmail();
  const { actorId: from } = await linkedChat({
    name: 'Ana Souza',
    external_id: `email:${email}`,
  });
  await pollUntil({
    read: async () => {
      return receiver.notices();
    },
    done: (notices) => {
      return notices.length > 0;
    },
  });
  const into = await link.createActor();
  expect(await joinActors({ from, into, shape: 'accounts' })).toEqual({
    status: 'joined',
  });
  receiver.state.deliveries.length = 0;
  receiver.state.status = 200;

  const notices = await sentNotices();
  expect(
    notices.map(({ body }) => {
      return body.email;
    })
  ).toEqual([email]);
});
