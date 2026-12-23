import { db } from 'src/db';
import {
  type ChannelEventFacts,
  emitChannelEvent,
} from 'src/lib/channelEvents';
import {
  eventBus,
  type NaturaliEngineEvent,
  type NaturaliEngineEventTypeFor,
} from 'src/lib/eventBus';

import {
  connectFixtureKinds,
  setupChannelProject,
  TELEGRAM_SECRET,
} from '../../fixtures/channels/connectedKinds';

// No entry point receives a message yet, so nothing reaches the emitter: a
// `lib/` test per the keep-list rule.

describe('channel events', () => {
  let kinds: ReturnType<typeof connectFixtureKinds>;
  let project: Awaited<ReturnType<typeof setupChannelProject>>;
  let channelId: string;
  const heard: NaturaliEngineEvent[] = [];
  const hear = (event: NaturaliEngineEvent) => {
    if (event.resourceType === 'channel') heard.push(event);
  };

  beforeAll(async () => {
    kinds = connectFixtureKinds();
    project = await setupChannelProject({
      prefix: 'chevents',
      policyActions: ['channels:*'],
    });
    channelId = await project.createTelegramChannel({
      agentId: await project.createAgent(),
    });
    eventBus.on('naturali-engine:event', hear);
  });

  afterAll(() => {
    eventBus.off('naturali-engine:event', hear);
    kinds.disconnect();
  });

  const message = {
    surface: 'dm',
    address_id: 'addr_1',
    session_id: 'session_1',
    message_id: '77',
  };

  test.each<
    [
      NaturaliEngineEventTypeFor<'channel'>,
      ChannelEventFacts[NaturaliEngineEventTypeFor<'channel'>],
    ]
  >([
    ['channels.message_received', message],
    [
      'channels.delivery_failed',
      {
        ...message,
        attempts: 5,
        error: { code: 'INTERNAL_ERROR', message: 'Unavailable' },
      },
    ],
  ])('%s carries the channel and the facts beside it', async (type, facts) => {
    heard.length = 0;
    const channel = await db.Channel.findOne({
      where: { publicId: channelId },
      rejectOnEmpty: true,
    });

    await db.sequelize.transaction((transaction) => {
      return emitChannelEvent({ type, channel, facts, transaction });
    });

    const read = await project.admin.get(`/api/v1/channels/${channelId}`);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({
      type,
      resourceId: channelId,
      name: read.body.srn,
    });
    expect(JSON.parse(JSON.stringify(heard[0].data))).toEqual({
      ...read.body,
      ...facts,
    });
    expect(JSON.stringify(heard[0])).not.toContain(TELEGRAM_SECRET);
  });
});
