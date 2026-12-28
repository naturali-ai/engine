import type { ChildProcess } from 'node:child_process';
import path from 'node:path';

import { db } from 'src/db';
import { uniteActors } from 'src/lib/actorUnion';

import {
  holdingsOf,
  ownOfEach,
  runUnions,
  settleUnions,
  startUnionProject,
  type UnionProject,
} from '../../fixtures/actorUnions';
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
import { startProcess } from '../../fixtures/channels/crashWorkerProcess';
import { pollUntil } from '../../fixtures/poll';

/**
 * A process is killed with `SIGKILL` at each write a union is made of, and at
 * each its queue item makes after it: nothing is lost, nothing is doubled, and
 * no caller is needed to go on once the union committed.
 */

type Write = { table: string; on: 'INSERT' | 'UPDATE' | 'DELETE' };
type Owned = Awaited<ReturnType<typeof ownOfEach>>;

const SCRIPT = path.join(__dirname, '../../fixtures/actorUnionProcess.ts');

let project: UnionProject;
let clientId: string;
let child: ChildProcess | undefined;

beforeAll(async () => {
  process.env.PLAYBOOK_WORKER_DISABLED = 'true';
  process.env.ACTOR_UNION_WORKER_DISABLED = 'true';
  project = await startUnionProject({ prefix: 'unioncrash' });
  clientId = await project.oauthClient();
  await createCrashGate();
});

afterAll(async () => {
  if (child) await kill(child);
  delete process.env.PLAYBOOK_WORKER_DISABLED;
  delete process.env.ACTOR_UNION_WORKER_DISABLED;
  await project.close();
});

/** Runs the process until it makes the write, and kills it there. */
const killAt = async (args: {
  write: Write;
  union?: { from: string; into: string; shape: string };
}): Promise<void> => {
  const { union, write } = args;
  await holdAfter(write);
  await closeGate();
  child = await startProcess({
    script: SCRIPT,
    env: {
      ACTOR_UNION_WORKER_DISABLED: 'false',
      ...(union && { UNION: JSON.stringify(union) }),
    },
  });
  await pollUntil({
    read: heldWrites,
    done: (writes) => {
      return writes === 1;
    },
  });
  await kill(child);
  await removeHolds([write.table]);
  await openGate();
  await lapseLeases();
};

const stateOf = async (publicIds: string[]) => {
  const rows = await db.Actor.findAll({
    where: { publicId: publicIds },
    order: [['id', 'ASC']],
    raw: true,
  });
  const held = [];
  for (const id of publicIds) held.push(await holdingsOf(id));
  return { rows, held };
};

const statusOf = async (at: string): Promise<number> => {
  return (await project.api().get(at)).status;
};

/** What a chat leaves to the account it joins, and what goes. */
const expectChatJoined = async (args: { owned: Owned; into: string }) => {
  const { into, owned } = args;
  expect(await holdingsOf(owned.actorId)).toEqual({});
  expect(await holdingsOf(into)).toEqual({
    'Actor.mergedIntoId': 1,
    'PlaybookCase.actorId': 2,
    'Memory.actorId': 1,
    'ActorIdentity.actorId': 1,
  });
  for (const id of owned.cases) {
    expect(await statusOf(`/api/v1/playbook-cases/${id}`)).toBe(200);
  }
  expect(await statusOf(`/api/v1/memories/${owned.memoryId}`)).toBe(200);
  expect(await statusOf(`/api/v1/sessions/${owned.sessionId}`)).toBe(404);
  expect(
    await statusOf(`/api/v1/oauth-connections/${owned.connectionId}`)
  ).toBe(404);
};

const UNION_WRITES: Write[] = [
  { table: 'playbook_cases', on: 'UPDATE' },
  { table: 'sessions', on: 'UPDATE' },
  { table: 'conversations', on: 'UPDATE' },
  { table: 'conversation_messages', on: 'UPDATE' },
  { table: 'memories', on: 'UPDATE' },
  { table: 'oauth_connections', on: 'UPDATE' },
  { table: 'actor_identities', on: 'UPDATE' },
  { table: 'actors', on: 'UPDATE' },
  { table: 'queue_items', on: 'INSERT' },
];

describe('killed inside the union', () => {
  let owned: Owned;
  let into: string;

  beforeAll(async () => {
    owned = await ownOfEach({ project, clientId });
    into = await project.actor();
  });

  test.each(UNION_WRITES)(
    'at the $on of $table, nothing of it was written',
    async (write) => {
      const from = owned.actorId;
      const before = await stateOf([from, into]);

      await killAt({ write, union: { from, into, shape: 'accounts' } });

      expect(await stateOf([from, into])).toEqual(before);
      expect(await runUnions()).toBe(0);
    }
  );

  test('asked again, it is whole', async () => {
    const from = owned.actorId;

    expect(await uniteActors({ from, into, shape: 'accounts' })).toEqual({
      status: 'joined',
    });

    expect(await settleUnions()).toBe(0);
    expect(await holdingsOf(from)).toEqual({});
    expect(await holdingsOf(into)).toEqual({
      'Actor.mergedIntoId': 1,
      'PlaybookCase.actorId': 2,
      'Session.actorId': 1,
      'Conversation.actorId': 1,
      'ConversationMessage.actorId': 1,
      'Memory.actorId': 1,
      'OauthConnection.actorId': 1,
      'ActorIdentity.actorId': 1,
    });
  });
});

const ITEM_WRITES: Write[] = [
  { table: 'queue_items', on: 'UPDATE' },
  { table: 'actors', on: 'UPDATE' },
  { table: 'documents', on: 'DELETE' },
  { table: 'sessions', on: 'DELETE' },
  { table: 'oauth_connections', on: 'DELETE' },
];

describe('killed after the union committed', () => {
  test.each(ITEM_WRITES)(
    'at the $on of $table, another worker ends it',
    async (write) => {
      const owned = await ownOfEach({ project, clientId });
      const into = await project.actor();
      await uniteActors({ from: owned.actorId, into, shape: 'chat' });

      await killAt({ write });

      expect(await settleUnions()).toBe(0);
      await expectChatJoined({ owned, into });
    }
  );
});
