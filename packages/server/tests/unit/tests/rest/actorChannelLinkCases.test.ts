import { db } from 'src/db';
import type { Transaction } from 'src/lib/dbTransaction';

import { sessionOf } from '../../fixtures/channels/channelFlow';
import { erasuresDone } from '../../fixtures/channels/erasures';
import { KIND_DRIVERS } from '../../fixtures/channels/kindDrivers';
import { DECLINED, startLinkFlow } from '../../fixtures/channels/linkFlow';
import {
  startConnections,
  startHoldings,
} from '../../fixtures/channels/linkHoldings';
import { pollUntil } from '../../fixtures/poll';

/**
 * What a chat held before it was linked goes to the account or is erased, as
 * the person chose in the app, on the one yes the chat asks for.
 */

const BRINGS =
  'The cases and what was saved about you here go to that account, and this cannot be undone. What was said in the chats so far is deleted.';
const ERASES =
  'The cases, what was saved about you here and what was said in the chats so far are deleted.';
const SAYS_NOTHING =
  'you will see its cases. What was said in the chats so far is deleted.';
const DISCONNECTS =
  'What was said in the chats so far is deleted. The accounts of other services you connected here are disconnected.';
const REFUSED =
  'This chat could not be linked with its cases, so nothing changed. In the app, try again or turn off the option to bring the cases.';
const DONE =
  'Done. This chat is linked to “Ana”. To unlink it, write UNLINK here.';

const CHOICES = [
  { choice: 'chose nothing', bringCases: undefined, says: BRINGS },
  { choice: 'chose to bring them', bringCases: true, says: BRINGS },
  { choice: 'chose not to', bringCases: false, says: ERASES },
];

let link: Awaited<ReturnType<typeof startLinkFlow>>;
let flow: typeof link.flow;
let holdings: Awaited<ReturnType<typeof startHoldings>>;
let connections: Awaited<ReturnType<typeof startConnections>>;

beforeAll(async () => {
  link = await startLinkFlow({ prefix: 'chcases' });
  flow = link.flow;
  holdings = await startHoldings(link);
  connections = await startConnections(link);
});

afterAll(async () => {
  await link.stop();
  await connections.close();
});

beforeEach(() => {
  flow.reset();
});

/** A chat that said something, and the actor created for its address. */
const startedChat = async (args: Parameters<typeof link.startChat>[0] = {}) => {
  const chat = await link.startChat(args);
  await chat.say('hello');
  const { id: addressId, actor_id: contact } = await link.addressOf(
    chat.identifier
  );
  const session = await sessionOf({ channelId: chat.channelId });
  const account = await link.createActor({ name: 'Ana' });
  const codeFor = (bringCases?: boolean, language?: string) => {
    return link.codeFor({
      actorId: account,
      channelId: chat.channelId,
      bringCases,
      language,
    });
  };
  return {
    ...chat,
    account,
    addressId,
    codeFor,
    contact,
    sessionId: session.publicId,
  };
};

type Chat = Awaited<ReturnType<typeof startedChat>>;

const actorOf = async ({ identifier }: Chat): Promise<string> => {
  return (await link.addressOf(identifier)).actor_id;
};

const bindTo = async (args: { chat: Chat; actorId: string | null }) => {
  const res = await flow.project.admin
    .patch(`/api/v1/addresses/${args.chat.addressId}`)
    .send({ actor_id: args.actorId });
  expect(res.status).toBe(200);
};

describe.each(KIND_DRIVERS)('a $kind chat', (driver) => {
  test.each(CHOICES)(
    'with a case, whose person $choice, says it once and does it on one yes',
    async ({ bringCases, says }) => {
      const chat = await startedChat({ driver });
      const { account, contact, sessionId } = chat;
      const caseId = await holdings.openCase(contact);
      const memoryId = await holdings.remember(contact);

      const asked = await chat.say(await chat.codeFor(bringCases));
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain(says);
      expect(await holdings.caseOwner(caseId)).toBe(contact);
      expect(await actorOf(chat)).toBe(contact);

      expect(await chat.say('yes')).toEqual([DONE]);
      await erasuresDone();

      expect(await actorOf(chat)).toBe(account);
      const owner = bringCases === false ? null : account;
      expect(await holdings.caseOwner(caseId)).toBe(owner);
      expect(await holdings.memoryOwner(memoryId)).toBe(owner);
      expect(await link.statusOf(`/api/v1/sessions/${sessionId}`)).toBe(404);
      expect(await chat.say('again')).toEqual(['You said: again']);
      const next = await sessionOf({ channelId: chat.channelId });
      expect(next.publicId).not.toBe(sessionId);
    }
  );

  test.each([true, false])(
    'with nothing saved is asked with no word of it (bring_cases %j)',
    async (bringCases) => {
      const chat = await startedChat({ driver });

      const [asked] = await chat.say(await chat.codeFor(bringCases));
      expect(asked).toContain(SAYS_NOTHING);
      expect(await chat.say('yes')).toEqual([DONE]);
      expect(await actorOf(chat)).toBe(chat.account);
    }
  );

  test('whose cases cannot be moved is told so, with nothing changed', async () => {
    const chat = await startedChat({ driver });
    const { contact } = chat;
    const caseId = await holdings.openCase(contact);
    await holdings.nameInPolicy(contact);
    await chat.say(await chat.codeFor());

    expect(await chat.say('yes')).toEqual([REFUSED]);
    await erasuresDone();

    expect(await actorOf(chat)).toBe(contact);
    expect(await holdings.caseOwner(caseId)).toBe(contact);
    // The question is over, and the conversation is the same.
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    const session = await sessionOf({ channelId: chat.channelId });
    expect(session.publicId).toBe(chat.sessionId);
  });

  test.each([
    { bringCases: true, says: BRINGS },
    { bringCases: false, says: ERASES },
  ])(
    'whose first case began after the question is asked again (bring_cases $bringCases)',
    async ({ bringCases, says }) => {
      const chat = await startedChat({ driver });
      const { account, contact } = chat;
      const [asked] = await chat.say(await chat.codeFor(bringCases));
      expect(asked).toContain(SAYS_NOTHING);
      const caseId = await holdings.openCase(contact);

      const again = await chat.say('yes');
      expect(again).toHaveLength(1);
      expect(again[0]).toContain(says);
      await erasuresDone();
      expect(await actorOf(chat)).toBe(contact);
      expect(await holdings.caseOwner(caseId)).toBe(contact);

      expect(await chat.say('yes')).toEqual([DONE]);
      await erasuresDone();
      expect(await holdings.caseOwner(caseId)).toBe(
        bringCases ? account : null
      );
    }
  );

  test.each([true, false])(
    'treats a case begun after a question that spoke of cases as chosen (bring_cases %j)',
    async (bringCases) => {
      const chat = await startedChat({ driver });
      const { account, contact } = chat;
      await holdings.openCase(contact);
      await chat.say(await chat.codeFor(bringCases));
      const later = await holdings.openCase(contact);

      expect(await chat.say('yes')).toEqual([DONE]);
      await erasuresDone();
      expect(await holdings.caseOwner(later)).toBe(bringCases ? account : null);
    }
  );

  test.each([true, false])(
    'connected to another service is told it is disconnected (bring_cases %j)',
    async (bringCases) => {
      const chat = await startedChat({ driver });
      const id = await connections.connect(chat.contact);

      const [asked] = await chat.say(await chat.codeFor(bringCases));
      expect(asked).toContain(`you will see its cases. ${DISCONNECTS}\n\n`);
      expect(await chat.say('yes')).toEqual([DONE]);
      await pollUntil({
        read: () => {
          return link.statusOf(`/api/v1/oauth-connections/${id}`);
        },
        done: (status) => {
          return status === 404;
        },
      });
    }
  );

  test('told of the yes twice brings each case once', async () => {
    const chat = await startedChat({ driver });
    await holdings.openCase(chat.contact);
    await holdings.openCase(chat.contact);
    await chat.say(await chat.codeFor());
    const yes = { text: 'yes', person: chat.person, id: 600_000 + chat.person };
    const before = flow.posts(driver).length;

    await link.settling({
      channelId: chat.channelId,
      send: () => {
        return chat.write(yes);
      },
    });
    await chat.write(yes);
    expect(await chat.say('again')).toEqual(['You said: again']);

    const texts = flow.posts(driver).slice(before);
    expect(
      texts.map(({ text }) => {
        return text;
      })
    ).toEqual([DONE, 'You said: again']);
    expect(await holdings.casesOf(chat.account)).toBe(2);
  });
});

describe('the question', () => {
  test.each([
    {
      language: 'pt',
      bringCases: true,
      text: 'Vincular este contato a “Ana”?\n\nQuem usa essa conta vai ler o que você escrever, em todas as conversas deste contato com esta empresa, e você vai ver os casos dela. Os casos e o que foi salvo sobre você aqui vão para essa conta, e isso não dá para desfazer. O que foi dito nas conversas até agora é apagado.\n\nResponda SIM em até 10 minutos para vincular. Qualquer outra resposta não muda nada. Se você não pediu isto no app, não responda SIM.',
    },
    {
      language: 'pt',
      bringCases: false,
      text: 'Vincular este contato a “Ana”?\n\nQuem usa essa conta vai ler o que você escrever, em todas as conversas deste contato com esta empresa, e você vai ver os casos dela. Os casos, o que foi salvo sobre você aqui e o que foi dito nas conversas até agora são apagados.\n\nResponda SIM em até 10 minutos para vincular. Qualquer outra resposta não muda nada. Se você não pediu isto no app, não responda SIM.',
    },
    {
      language: 'es',
      bringCases: true,
      text: '¿Vincular este contacto a “Ana”?\n\nQuien use esa cuenta leerá lo que escribas, en todos los chats de este contacto con esta empresa, y tú verás sus casos. Los casos y lo que se guardó sobre ti aquí pasan a esa cuenta, y esto no se puede deshacer. Lo que se dijo en los chats hasta ahora se borra.\n\nResponde SÍ en 10 minutos para vincularlo. Cualquier otra respuesta no cambia nada. Si no pediste esto en la app, no respondas SÍ.',
    },
    {
      language: 'en',
      bringCases: true,
      text: `Link this contact to “Ana”?\n\nWhoever uses that account will read what you write, in every chat this contact has with this business, and you will see its cases. ${BRINGS}\n\nReply YES within 10 minutes to link it. Any other answer changes nothing. If you did not ask for this in the app, do not reply YES.`,
    },
  ])(
    'reads whole in $language (bring_cases $bringCases)',
    async ({ bringCases, language, text }) => {
      const chat = await startedChat();
      await holdings.openCase(chat.contact);

      expect(await chat.say(await chat.codeFor(bringCases, language))).toEqual([
        text,
      ]);
    }
  );

  test('speaks of what was saved with no case', async () => {
    const chat = await startedChat();
    const memoryId = await holdings.remember(chat.contact);

    const [asked] = await chat.say(await chat.codeFor());
    expect(asked).toContain(BRINGS);
    await chat.say('yes');
    expect(await holdings.memoryOwner(memoryId)).toBe(chat.account);
  });

  test('speaks of no case to an address that never wrote', async () => {
    const chat = await link.startChat();
    const actorId = await link.createActor({ name: 'Ana' });
    const code = await link.codeFor({ actorId, channelId: chat.channelId });

    expect((await chat.say(code))[0]).toContain(SAYS_NOTHING);
    expect(await chat.say('yes')).toEqual([DONE]);
  });
});

describe('an account of another service', () => {
  test('connected after a question that spoke of cases alone is asked about', async () => {
    const chat = await startedChat();
    const caseId = await holdings.openCase(chat.contact);
    const [asked] = await chat.say(await chat.codeFor());
    expect(asked).not.toContain('disconnected');
    const id = await connections.connect(chat.contact);

    const [again] = await chat.say('yes');
    expect(again).toContain('this cannot be undone.');
    expect(again).toContain(DISCONNECTS);
    expect(await link.statusOf(`/api/v1/oauth-connections/${id}`)).toBe(200);
    expect(await holdings.caseOwner(caseId)).toBe(chat.contact);

    expect(await chat.say('yes')).toEqual([DONE]);
    expect(await holdings.caseOwner(caseId)).toBe(chat.account);
  });

  test('is spoken of after the cases that are erased', async () => {
    const chat = await startedChat();
    await holdings.openCase(chat.contact);
    await connections.connect(chat.contact);

    const [asked] = await chat.say(await chat.codeFor(false));
    expect(asked).toContain(
      `${ERASES} The accounts of other services you connected here are disconnected.\n\n`
    );
  });

  test('whose connection was never completed is not spoken of', async () => {
    const chat = await startedChat();
    await connections.begin(chat.contact);

    const [asked] = await chat.say(await chat.codeFor());
    expect(asked).not.toContain('disconnected');
    expect(await chat.say('yes')).toEqual([DONE]);
  });

  test.each([
    [
      'pt',
      'é apagado. As contas de outros serviços que você conectou aqui são desconectadas.\n\n',
    ],
    [
      'es',
      'se borra. Las cuentas de otros servicios que conectaste aquí se desconectan.\n\n',
    ],
  ])('reads in %s', async (language, text) => {
    const chat = await startedChat();
    await connections.connect(chat.contact);
    const [asked] = await chat.say(await chat.codeFor(true, language));
    expect(asked).toContain(text);
  });
});

describe.each([true, false])('with bring_cases %j', (bringCases) => {
  test.each(['no', 'what is this?'])(
    '%j moves and erases nothing',
    async (answer) => {
      const chat = await startedChat();
      const caseId = await holdings.openCase(chat.contact);
      await chat.say(await chat.codeFor(bringCases));

      await chat.say(answer);
      await erasuresDone();

      expect(await actorOf(chat)).toBe(chat.contact);
      expect(await holdings.caseOwner(caseId)).toBe(chat.contact);
      expect(await link.statusOf(`/api/v1/sessions/${chat.sessionId}`)).toBe(
        200
      );
    }
  );

  test('nothing of an actor a person gave the address is touched', async () => {
    const chat = await startedChat();
    const own = await link.createActor();
    const caseId = await holdings.openCase(own);
    await chat.say(await chat.codeFor(bringCases));
    await bindTo({ chat, actorId: own });

    expect(await chat.say('yes')).toEqual([DECLINED]);
    await erasuresDone();
    expect(await actorOf(chat)).toBe(own);
    expect(await holdings.caseOwner(caseId)).toBe(own);
  });

  test('an address given the account meanwhile keeps the account’s cases', async () => {
    const chat = await startedChat();
    const caseId = await holdings.openCase(chat.account);
    await chat.say(await chat.codeFor(bringCases));
    await bindTo({ chat, actorId: chat.account });

    expect(await chat.say('yes')).toEqual([DECLINED]);
    await erasuresDone();
    expect(await actorOf(chat)).toBe(chat.account);
    expect(await holdings.caseOwner(caseId)).toBe(chat.account);
  });
});

test('PATCH /addresses erases what the chat held, whatever its person chose', async () => {
  const chat = await startedChat();
  const caseId = await holdings.openCase(chat.contact);
  await chat.say(await chat.codeFor(true));

  await bindTo({ chat, actorId: chat.account });
  await erasuresDone();

  expect(await holdings.caseOwner(caseId)).toBeNull();
});

test.each(['false', 0, null])(
  'bring_cases %j is 400, for a choice is never guessed',
  async (bringCases) => {
    const chat = await link.startChat();
    const res = await link.askCode({
      actorId: await link.createActor(),
      channelId: chat.channelId,
      bringCases,
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  }
);

describe('at once', () => {
  /** What each connection waits on a row lock for, by the table it reads. */
  const waitingOn = async (): Promise<string[]> => {
    const [rows] = await db.sequelize.query(
      `SELECT substring(query from 'FROM "([a-z_]+)"') AS "table"
         FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
        ORDER BY 1`
    );
    return (rows as Array<{ table: string }>).map(({ table }) => {
      return table;
    });
  };

  /** Keeps every link row from being read for update while `during` runs. */
  const holdingLinks = async (during: () => Promise<void>): Promise<void> => {
    await db.sequelize.transaction(async (transaction: Transaction) => {
      await db.ActorChannelLink.findAll({
        where: { status: 'confirming' },
        lock: true,
        transaction,
      });
      await during();
    });
  };

  const untilWaitingOn = (tables: string[]) => {
    return pollUntil({
      read: waitingOn,
      done: (found) => {
        return JSON.stringify(found) === JSON.stringify(tables);
      },
    });
  };

  test('two chats linked into one account wait for each other, and both bring their cases', async () => {
    const first = await startedChat();
    const second = await startedChat();
    const cases: string[] = [];
    for (const chat of [first, second]) {
      cases.push(await holdings.openCase(chat.contact));
      const code = await link.codeFor({
        actorId: first.account,
        channelId: chat.channelId,
      });
      await chat.say(code);
    }

    let answers: Promise<unknown> = Promise.resolve();
    await holdingLinks(async () => {
      answers = Promise.all(
        [first, second].map((chat) => {
          return chat.sayAtOnce([{ text: 'yes', person: chat.person }]);
        })
      );
      await untilWaitingOn(['actor_channel_links', 'actors']);
    });
    await answers;

    for (const chat of [first, second]) {
      expect(await actorOf(chat)).toBe(first.account);
    }
    for (const id of cases) {
      expect(await holdings.caseOwner(id)).toBe(first.account);
    }
  });

  test('an address given the account while its chat says yes waits for the yes', async () => {
    const chat = await startedChat();
    const caseId = await holdings.openCase(chat.contact);
    await chat.say(await chat.codeFor());

    let answers: Promise<unknown> = Promise.resolve();
    await holdingLinks(async () => {
      const yes = chat.say('yes');
      await untilWaitingOn(['actor_channel_links']);
      answers = Promise.all([yes, bindTo({ chat, actorId: chat.account })]);
      await untilWaitingOn(['actor_channel_links', 'actors']);
    });
    await answers;

    expect(await actorOf(chat)).toBe(chat.account);
    expect(await holdings.caseOwner(caseId)).toBe(chat.account);
  });

  test('a chat’s two yeses link it once', async () => {
    const chat = await startedChat();
    await holdings.openCase(chat.contact);
    await chat.say(await chat.codeFor());
    const before = flow.posts(KIND_DRIVERS[0]).length;

    await chat.sayAtOnce([
      { text: 'yes', person: chat.person },
      { text: 'yes', person: chat.person },
    ]);

    const texts = flow
      .posts(KIND_DRIVERS[0])
      .slice(before)
      .map(({ text }) => {
        return text;
      });
    expect(
      texts.filter((text) => {
        return text === DONE;
      })
    ).toHaveLength(1);
    expect(await holdings.casesOf(chat.account)).toBe(1);
  });
});

describe('beside a question to unlink', () => {
  const UNLINKED =
    'Done. This chat is not linked to any account. Whatever you write from now on is from a new contact.';

  test('what a link brought stays in the account the chat unlinks from', async () => {
    const chat = await startedChat();
    const caseId = await holdings.openCase(chat.contact);
    await chat.say(await chat.codeFor());
    await chat.say('yes');

    await chat.say('UNLINK');
    expect(await chat.say('yes')).toEqual([UNLINKED]);
    await erasuresDone();

    expect(await actorOf(chat)).toBeNull();
    expect(await holdings.caseOwner(caseId)).toBe(chat.account);
  });

  test('one left open is not answered once a link is confirmed elsewhere', async () => {
    const chat = await startedChat();
    await chat.say(await chat.codeFor());
    await chat.say('yes');
    const sibling = await link.startChat({ person: chat.person });
    expect((await chat.say('UNLINK'))[0]).toContain('Unlink this contact');

    await bindTo({ chat, actorId: null });
    await sibling.say('hello');
    const caseId = await holdings.openCase(await actorOf(chat));
    await sibling.say(
      await link.codeFor({
        actorId: chat.account,
        channelId: sibling.channelId,
      })
    );
    expect(await sibling.say('yes')).toEqual([DONE]);

    expect((await chat.say('yes'))[0]).toContain('Nothing was unlinked.');
    await erasuresDone();
    expect(await actorOf(chat)).toBe(chat.account);
    expect(await holdings.caseOwner(caseId)).toBe(chat.account);
  });

  test('a link’s question left open ends as the word is written, and its yes only unlinks', async () => {
    const chat = await startedChat();
    const other = await link.createActor({ name: 'Bia' });
    const caseId = await holdings.openCase(other);
    await chat.say(await chat.codeFor());
    await bindTo({ chat, actorId: other });

    expect((await chat.say('UNLINK'))[0]).toContain('from “Bia”?');
    expect(await chat.say('yes')).toEqual([UNLINKED]);
    expect(await chat.say('yes')).toEqual(['You said: yes']);
    await erasuresDone();

    expect(await holdings.caseOwner(caseId)).toBe(other);
    expect(await holdings.casesOf(chat.account)).toBe(0);
    expect(await actorOf(chat)).not.toBe(chat.account);
  });
});

describe('a yes the database aborts as a deadlock', () => {
  /** Aborts the first join of an actor, and none after it. */
  beforeEach(async () => {
    await db.sequelize.query(`
      CREATE SEQUENCE aborted_unions;
      CREATE FUNCTION abort_union() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF nextval('aborted_unions') = 1 THEN
            RAISE EXCEPTION 'deadlock detected' USING ERRCODE = '40P01';
          END IF;
          RETURN NEW;
        END $$;
      CREATE TRIGGER abort_union BEFORE UPDATE OF merged_into_id ON actors
        FOR EACH ROW
        WHEN (OLD.merged_into_id IS NULL AND NEW.merged_into_id IS NOT NULL)
        EXECUTE FUNCTION abort_union();`);
  });

  afterEach(async () => {
    await db.sequelize.query(`
      DROP TRIGGER abort_union ON actors;
      DROP FUNCTION abort_union;
      DROP SEQUENCE aborted_unions;`);
  });

  test.each(KIND_DRIVERS)(
    'is tried again, and links a $kind chat once',
    async (driver) => {
      const chat = await startedChat({ driver });
      const caseId = await holdings.openCase(chat.contact);
      await chat.say(await chat.codeFor());

      expect(await chat.say('yes')).toEqual([DONE]);

      const [[{ unions }]] = (await db.sequelize.query(
        'SELECT last_value::int AS unions FROM aborted_unions'
      )) as [Array<{ unions: number }>, unknown];
      expect(unions).toBe(2);
      expect(await actorOf(chat)).toBe(chat.account);
      expect(await holdings.caseOwner(caseId)).toBe(chat.account);
      expect(await holdings.casesOf(chat.account)).toBe(1);
    }
  );
});

test('a chat links again after it was unlinked, as a new contact', async () => {
  const chat = await startedChat();
  const caseId = await holdings.openCase(chat.contact);
  await chat.say(await chat.codeFor());
  await chat.say('yes');
  await bindTo({ chat, actorId: null });
  await erasuresDone();
  expect(await holdings.caseOwner(caseId)).toBe(chat.account);

  await chat.chatOf(chat.person).say('hello');
  const contact = await actorOf(chat);
  expect(contact).not.toBe(chat.account);
  const later = await holdings.openCase(contact);
  const other = await link.createActor();
  const code = await link.codeFor({
    actorId: other,
    channelId: chat.channelId,
    bringCases: false,
  });
  await chat.say(code);
  expect((await chat.say('yes'))[0]).toContain('Done.');
  await erasuresDone();

  expect(await holdings.caseOwner(later)).toBeNull();
  expect(await holdings.caseOwner(caseId)).toBe(chat.account);
});
