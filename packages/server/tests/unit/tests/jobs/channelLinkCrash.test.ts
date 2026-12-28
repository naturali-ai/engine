import type { ChildProcess } from 'node:child_process';

import { startQueueWorker, stopQueueWorker } from 'src/lib/queues';

import { sessionOf } from '../../fixtures/channels/channelFlow';
import {
  closeGate,
  createCrashGate,
  heldWrites,
  holdAfter,
  kill,
  lapseLeases,
  openGate,
  removeHolds,
} from '../../fixtures/channels/crashHarness';
import { startWorker } from '../../fixtures/channels/crashWorkerProcess';
import { erasuresDone } from '../../fixtures/channels/erasures';
import {
  KIND_DRIVERS,
  type KindDriver,
} from '../../fixtures/channels/kindDrivers';
import {
  startLinkFlow,
  storedLink,
  telegram,
} from '../../fixtures/channels/linkFlow';
import { startHoldings } from '../../fixtures/channels/linkHoldings';
import { startProviderServer } from '../../fixtures/channels/providerServer';
import { pollUntil } from '../../fixtures/poll';

/**
 * A worker is killed with `SIGKILL` at each write the yes that links a chat is
 * made of: nothing of it was written, and another worker does all of it, once.
 */

type Write = { table: string; on: 'INSERT' | 'UPDATE' | 'DELETE' };

const DONE =
  'Done. This chat is linked to “Ana”. To unlink it, write UNLINK here.';

let link: Awaited<ReturnType<typeof startLinkFlow>>;
let holdings: Awaited<ReturnType<typeof startHoldings>>;
/** What the killed worker would post to. */
let provider: Awaited<ReturnType<typeof startProviderServer>>;
let worker: ChildProcess | undefined;

beforeAll(async () => {
  // Before the flow's, which a kind that calls an API of its own must reach.
  provider = await startProviderServer();
  link = await startLinkFlow({ prefix: 'linkcrash' });
  holdings = await startHoldings(link);
  await createCrashGate();
});

afterAll(async () => {
  if (worker) await kill(worker);
  delete process.env.CHANNEL_WORKER_DISABLED;
  await link.stop();
  await provider.close();
});

/** Leaves the channels' queues to the worker of its own, and takes them back. */
const pauseQueues = async (): Promise<void> => {
  process.env.CHANNEL_WORKER_DISABLED = 'true';
  await stopQueueWorker({ timeoutMs: 1000 });
};
const resumeQueues = (): void => {
  process.env.CHANNEL_WORKER_DISABLED = 'false';
  startQueueWorker();
};

/** A chat with a case and a memory, asked whether to link. */
const askedChat = async (args: { driver: KindDriver; bringCases: boolean }) => {
  const { bringCases, driver } = args;
  const chat = await link.startChat({ driver });
  await chat.say('hello');
  const { actor_id: contact } = await link.addressOf(chat.identifier);
  const account = await link.createActor({ name: 'Ana' });
  const session = await sessionOf({ channelId: chat.channelId });
  const caseId = await holdings.openCase(contact);
  const memoryId = await holdings.remember(contact);
  await chat.say(
    await link.codeFor({
      actorId: account,
      channelId: chat.channelId,
      bringCases,
    })
  );
  return {
    ...chat,
    account,
    contact,
    /** Whose each thing is, and whether the question still waits. */
    state: async () => {
      return {
        address: (await link.addressOf(chat.identifier)).actor_id,
        case: await holdings.caseOwner(caseId),
        memory: await holdings.memoryOwner(memoryId),
        session: await link.statusOf(`/api/v1/sessions/${session.publicId}`),
        casesOfAccount: await holdings.casesOf(account),
        question: (await storedLink(account)).status,
      };
    },
  };
};

/** Says yes to a worker killed at the write. */
const killAt = async (args: {
  write: Write;
  chat: Awaited<ReturnType<typeof askedChat>>;
}): Promise<void> => {
  const { chat, write } = args;
  await pauseQueues();
  await chat.write({ text: 'yes', person: chat.person });
  await holdAfter(write);
  await closeGate();
  worker = await startWorker({ providerUrl: provider.url });
  await pollUntil({
    read: heldWrites,
    done: (writes) => {
      return writes === 1;
    },
  });
  await kill(worker);
  await removeHolds([write.table]);
  await openGate();
  await lapseLeases();
};

const expectDoneOnce = async (args: {
  driver: KindDriver;
  write: Write;
  bringCases: boolean;
}): Promise<void> => {
  const { bringCases, driver, write } = args;
  const chat = await askedChat({ driver, bringCases });
  const { account } = chat;
  const before = await chat.state();
  expect(before).toEqual({
    address: chat.contact,
    case: chat.contact,
    memory: chat.contact,
    session: 200,
    casesOfAccount: 0,
    question: 'confirming',
  });
  const { posts } = link.flow;
  const said = posts(driver).length;

  await killAt({ write, chat });
  expect(await chat.state()).toEqual(before);

  resumeQueues();
  await pollUntil({
    read: () => {
      return posts(driver).slice(said);
    },
    done: (found) => {
      return found.length > 0;
    },
  });
  await erasuresDone();

  const owner = bringCases ? account : null;
  await pollUntil({
    read: chat.state,
    done: (state) => {
      return state.session === 404;
    },
  });
  expect(await chat.state()).toEqual({
    address: account,
    case: owner,
    memory: owner,
    session: 404,
    casesOfAccount: bringCases ? 1 : 0,
    question: 'spent',
  });
  expect(
    posts(driver)
      .slice(said)
      .map(({ text }) => {
        return text;
      })
  ).toEqual([DONE]);
};

const LINK_WRITES: Write[] = [
  { table: 'channel_conversations', on: 'DELETE' },
  { table: 'addresses', on: 'UPDATE' },
  { table: 'queue_items', on: 'INSERT' },
  { table: 'actor_channel_links', on: 'UPDATE' },
  { table: 'channel_deliveries', on: 'INSERT' },
];

const UNION_WRITES: Write[] = [
  { table: 'playbook_cases', on: 'UPDATE' },
  { table: 'memories', on: 'UPDATE' },
];

test.each([...LINK_WRITES, ...UNION_WRITES])(
  'bringing the cases, killed at the $on of $table',
  async (write) => {
    await expectDoneOnce({ driver: telegram, write, bringCases: true });
  }
);

test.each(LINK_WRITES)(
  'erasing the cases, killed at the $on of $table',
  async (write) => {
    await expectDoneOnce({ driver: telegram, write, bringCases: false });
  }
);

test.each(KIND_DRIVERS)(
  'a $kind chat, killed as its actor joins the account',
  async (driver) => {
    const write: Write = { table: 'actors', on: 'UPDATE' };
    await expectDoneOnce({ driver, write, bringCases: true });
  }
);
