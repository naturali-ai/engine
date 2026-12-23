import { db } from 'src/db';
import { purgeSettledChannelRecords } from 'src/lib/channelRetention';

import {
  connectFixtureKinds,
  setupChannelProject,
} from '../../fixtures/channels/connectedKinds';

const DAY_MS = 24 * 60 * 60 * 1000;

let kinds: ReturnType<typeof connectFixtureKinds>;
let channelDbId: number;

beforeAll(async () => {
  kinds = connectFixtureKinds();
  const project = await setupChannelProject({
    prefix: 'chretain',
    policyActions: [],
  });
  const publicId = await project.createTelegramChannel({
    agentId: await project.createAgent(),
  });
  const channel = await db.Channel.findOne({
    where: { publicId },
    rejectOnEmpty: true,
  });
  channelDbId = channel.id as number;
});

afterAll(() => {
  kinds.disconnect();
});

test('drops what settled over 30 days ago, and never what is pending', async () => {
  for (const status of ['answered', 'pending']) {
    await db.ChannelInbound.create({
      channelId: channelDbId,
      dedupeKey: status,
      status,
    });
  }
  await db.ChannelDelivery.create({
    channelId: channelDbId,
    messageKey: 'sent',
    surface: 'dm',
    status: 'sent',
  });
  const purgeIn = (days: number) => {
    return purgeSettledChannelRecords({
      now: new Date(Date.now() + days * DAY_MS),
    });
  };

  expect(await purgeSettledChannelRecords()).toBe(0);
  expect(await purgeIn(29)).toBe(0);
  expect(await purgeIn(31)).toBe(2);

  const kept = await db.ChannelInbound.findAll();
  expect(
    kept.map(({ dedupeKey }) => {
      return dedupeKey;
    })
  ).toEqual(['pending']);
});
