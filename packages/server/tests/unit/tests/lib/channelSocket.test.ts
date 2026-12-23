import { db } from 'src/db';
import { openSocketSession } from 'src/lib/channelInbound';
import { channelRecords } from 'src/lib/channelRecords';

import {
  connectFixtureKinds,
  setupChannelProject,
} from '../../fixtures/channels/connectedKinds';

// No kind of this deployment receives on a socket, so nothing else reaches
// what one runs with.

let kinds: ReturnType<typeof connectFixtureKinds>;
let channelId: string;

beforeAll(async () => {
  process.env.CHANNEL_WORKER_DISABLED = 'true';
  kinds = connectFixtureKinds();
  const project = await setupChannelProject({
    prefix: 'chsocket',
    policyActions: [],
  });
  channelId = await project.createTelegramChannel({
    agentId: await project.createAgent(),
  });
});

afterAll(() => {
  delete process.env.CHANNEL_WORKER_DISABLED;
  kinds.disconnect();
});

const open = async () => {
  return openSocketSession({
    channel: await channelRecords.getByPublicId({ id: channelId }),
    signal: new AbortController().signal,
  });
};

test('the position to resume from is saved once every event before it is stored', async () => {
  const session = await open();
  // Neither is awaited: the save waits for both.
  const events = ['a', 'b'].map((dedupeKey) => {
    return session.onEvent({ dedupeKey, orderKey: '1', raw: {} });
  });
  await session.saveResumeState({ sequence: 2 });

  expect(await db.ChannelInbound.count()).toBe(2);
  await Promise.all(events);
  expect((await open()).resumeState).toEqual({ sequence: 2 });
});

test('is not saved past an event that could not be stored', async () => {
  const session = await open();
  const lost = session.onEvent({ dedupeKey: '', orderKey: '1', raw: {} });

  await expect(session.saveResumeState({ sequence: 3 })).rejects.toThrow();
  await expect(lost).rejects.toThrow();
  expect((await open()).resumeState).not.toEqual({ sequence: 3 });
});
