import { db } from 'src/db';
import { uniteActors } from 'src/lib/actorUnion';

import {
  ageUnions,
  holdingsOf,
  runUnions,
  startUnionProject,
  type UnionProject,
} from '../../fixtures/actorUnions';
import {
  closeGate,
  createCrashGate,
  heldWrites,
  holdInsert,
  openGate,
  removeHolds,
} from '../../fixtures/channels/crashHarness';
import { pollUntil } from '../../fixtures/poll';
import { proposeSteps } from '../../fixtures/scriptedModel';

/**
 * Work that read an actor before it was joined into another, and goes on after:
 * what it writes ends on the actor that stays, and the union's item waits for it.
 */

let project: UnionProject;
/** Ends the turn a test holds, which a failed one leaves held as it does its write. */
let release = () => {};
let held: Promise<unknown> = Promise.resolve();

beforeAll(async () => {
  process.env.PLAYBOOK_WORKER_DISABLED = 'true';
  process.env.ACTOR_UNION_WORKER_DISABLED = 'true';
  project = await startUnionProject({ prefix: 'unionlate' });
  await createCrashGate();
});

afterAll(async () => {
  delete process.env.PLAYBOOK_WORKER_DISABLED;
  delete process.env.ACTOR_UNION_WORKER_DISABLED;
  await project.close();
});

afterEach(async () => {
  release();
  await openGate();
  await held;
});

/** As after every request of before the union, the running turn older still. */
const passTheSettlePeriod = async () => {
  await ageUnions();
  await db.Generation.update(
    { startedAt: new Date(Date.now() - 2 * 60 * 60_000) },
    { where: { status: 'running' } }
  );
};

/** A session of `from` whose turn waits inside its first tool call. */
const startHeldTurn = async (from: string) => {
  const hold = await project.createTool();
  const agentId = await project.createAgent({
    max_steps: 4,
    knowledge_config: {
      memory_store_ids: [project.storeId],
      write_memory_store_id: project.storeId,
    },
    tool_bindings: [{ tool_id: hold.id }],
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  project.target.reply(`/${hold.name}`, async () => {
    await released;
    return { body: { ok: true } };
  });
  const { content } = proposeSteps([
    [{ name: hold.name, args: { amount: 1 } }],
    [{ name: 'write_memory', args: { content: 'likes trains' } }],
  ]);
  const sessionId = await project.session(from, content, agentId);
  const turn = project
    .api()
    .post(`/api/v1/sessions/${sessionId}/generate?wait=true`)
    .then((res) => {
      return res;
    });
  held = turn;
  await pollUntil({
    read: () => {
      return project.target.requestsAt(`/${hold.name}`).length;
    },
    done: (calls) => {
      return calls === 1;
    },
  });
  return { sessionId, turn };
};

describe('a turn in memory as its actor is joined', () => {
  test('of an account: it ends, and all it wrote is the staying actor’s', async () => {
    const [from, into] = [await project.actor(), await project.actor()];
    const { sessionId, turn } = await startHeldTurn(from);

    await uniteActors({ from, into, shape: 'accounts' });
    await runUnions();
    await passTheSettlePeriod();
    // The turn still runs, so the item stays for what it is yet to write.
    expect(await runUnions()).toBe(1);

    release();
    const res = await turn;
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('completed');
    expect(await runUnions()).toBe(0);

    // Who started it and what it spent stay as they were recorded.
    expect(await holdingsOf(from)).toEqual({
      'Generation.startedByActorId': 1,
      'UsageEvent.actorId': 3,
      'UsageEvent.actorPublicId': 3,
    });
    const own = await holdingsOf(into);
    expect(own['Memory.actorId']).toBe(1);
    expect(own['Session.actorId']).toBe(1);
    const session = await project.api().get(`/api/v1/sessions/${sessionId}`);
    expect(session.body.actor_id).toBe(into);
  });

  test('of a chat: its session goes once the turn ends, and what it learned stays', async () => {
    const [from, into] = [await project.actor(), await project.actor()];
    const { sessionId, turn } = await startHeldTurn(from);
    const status = async () => {
      return (await project.api().get(`/api/v1/sessions/${sessionId}`)).status;
    };

    await uniteActors({ from, into, shape: 'chat' });
    await runUnions();
    await passTheSettlePeriod();
    expect(await runUnions()).toBe(1);
    expect(await status()).toBe(200);

    release();
    expect((await turn).body.status).toBe('completed');
    expect(await runUnions()).toBe(0);

    expect(await status()).toBe(404);
    expect((await holdingsOf(into))['Memory.actorId']).toBe(1);
    expect((await holdingsOf(from))['ConversationMessage.actorId']).toBe(
      undefined
    );
  });
});

test('a row a request writes on the actor after it was joined moves in the last pass', async () => {
  const [from, into] = [await project.actor(), await project.actor()];
  await holdInsert({ table: 'memories', when: 'true' });
  await closeGate();
  const writing = project.memory(from);
  held = writing;
  await pollUntil({
    read: heldWrites,
    done: (writes) => {
      return writes === 1;
    },
  });

  await uniteActors({ from, into, shape: 'accounts' });
  expect(await runUnions()).toBe(1);
  await openGate();
  const memoryId = await writing;
  await removeHolds(['memories']);
  // Written with what the request had read before the union.
  expect(await holdingsOf(from)).toEqual({ 'Memory.actorId': 1 });

  await ageUnions();
  expect(await runUnions()).toBe(0);

  expect(await holdingsOf(from)).toEqual({});
  const memory = await project.api().get(`/api/v1/memories/${memoryId}`);
  expect(memory.body.actor_id).toBe(into);
});
