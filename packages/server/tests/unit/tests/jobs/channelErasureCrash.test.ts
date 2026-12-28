import type { ChildProcess } from 'node:child_process';

import { startQueueWorker, stopQueueWorker } from 'src/lib/queues';

import { setupChannelProject } from '../../fixtures/channels/connectedKinds';
import {
  closeGate,
  createCrashGate,
  heldWrites,
  holdDelete,
  kill,
  lapseLeases,
  query,
  removeHolds,
} from '../../fixtures/channels/crashHarness';
import { startWorker } from '../../fixtures/channels/crashWorkerProcess';
import {
  documentsOf,
  erasuresDone,
  openConversation,
  pendingErasures,
} from '../../fixtures/channels/erasures';
import { registerFixtureKinds } from '../../fixtures/channels/fixtureKinds';
import {
  httpProvider,
  startProviderServer,
} from '../../fixtures/channels/providerServer';
import { pollUntil } from '../../fixtures/poll';

/**
 * A worker is killed with `SIGKILL` while it erases what an address held, at
 * each of the commits an erasure is made of; another finishes it.
 */

let project: Awaited<ReturnType<typeof setupChannelProject>>;
let provider: Awaited<ReturnType<typeof startProviderServer>>;
let disconnect: () => void;
let worker: ChildProcess | undefined;

beforeAll(async () => {
  // Only the worker of its own erases, until this process takes over.
  process.env.CHANNEL_WORKER_DISABLED = 'true';
  process.env.CHANNEL_WORKER_INTERVAL_MS = '50';
  provider = await startProviderServer();
  disconnect = registerFixtureKinds(httpProvider(provider.url));
  project = await setupChannelProject({ prefix: 'cherase', policyActions: [] });
  await createCrashGate();
});

afterAll(async () => {
  if (worker) await kill(worker);
  await stopQueueWorker({ timeoutMs: 1000 });
  delete process.env.CHANNEL_WORKER_DISABLED;
  delete process.env.CHANNEL_WORKER_INTERVAL_MS;
  disconnect();
  await provider.close();
});

const statusOf = async (path: string): Promise<number> => {
  return (await project.admin.get(path)).status;
};

/** A conversation of two messages, its actor minted, on an address deleted. */
const deletedAddress = async (person: number) => {
  const agentId = await project.createActingAgent();
  const channelId = await project.createTelegramChannel({ agentId });
  const actorId = await project.post('/api/v1/actors', {
    project_id: project.projectId,
    name: `person ${person}`,
  });
  const addressId = await project.post('/api/v1/addresses', {
    project_id: project.projectId,
    identifier: `telegram:dm:${person}`,
  });
  const sessionId = await openConversation({
    post: project.post,
    agentId,
    channelId,
    addressId,
    mintedActorId: actorId,
    dedupeKey: String(person),
  });
  const documents = await documentsOf(sessionId);
  expect(await documents()).toBeGreaterThan(0);
  const res = await project.admin.delete(`/api/v1/addresses/${addressId}`);
  expect(res.status).toBe(204);
  expect(await pendingErasures()).toHaveLength(1);
  return { actorId, sessionId, documents };
};

test.each([
  { step: 'a session', table: 'sessions', sessionLeft: 200 },
  { step: 'its documents', table: 'documents', sessionLeft: 404 },
  { step: 'the minted actor', table: 'actors', sessionLeft: 404 },
])('killed deleting $step, it is finished by another', async (at) => {
  const held = await deletedAddress(8000 + at.table.length);
  await holdDelete({ table: at.table });
  await closeGate();
  worker = await startWorker({ providerUrl: provider.url });
  await pollUntil({
    read: heldWrites,
    done: (writes) => {
      return writes === 1;
    },
  });
  await kill(worker);
  await removeHolds([at.table]);
  await query('UPDATE crash_gate SET closed = false');
  // Killed after what it had committed, and before this step.
  expect(await statusOf(`/api/v1/sessions/${held.sessionId}`)).toBe(
    at.sessionLeft
  );
  expect(await statusOf(`/api/v1/actors/${held.actorId}`)).toBe(200);

  await lapseLeases();
  process.env.CHANNEL_WORKER_DISABLED = 'false';
  startQueueWorker();
  try {
    await erasuresDone();
  } finally {
    process.env.CHANNEL_WORKER_DISABLED = 'true';
    await stopQueueWorker({ timeoutMs: 1000 });
  }

  expect(await statusOf(`/api/v1/sessions/${held.sessionId}`)).toBe(404);
  expect(await statusOf(`/api/v1/actors/${held.actorId}`)).toBe(404);
  expect(await held.documents()).toBe(0);
});
