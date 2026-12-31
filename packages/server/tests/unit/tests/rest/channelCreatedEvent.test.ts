import { eventBus, type NaturaliEngineEvent } from 'src/lib/eventBus';

import {
  connectFixtureKinds,
  setupChannelProject,
  TELEGRAM_SECRET,
} from '../../fixtures/channels/connectedKinds';

const CHANNELS = '/api/v1/channels';

describe('channels.created', () => {
  let kinds: ReturnType<typeof connectFixtureKinds>;
  let project: Awaited<ReturnType<typeof setupChannelProject>>;
  let agentId: string;
  let bot = 0;
  const heard: NaturaliEngineEvent[] = [];
  const hear = (event: NaturaliEngineEvent) => {
    if (event.type === 'channels.created') heard.push(event);
  };

  const telegram = () => {
    bot += 1;
    return {
      kind: 'telegram',
      credentials: { bot_token: `${9100 + bot}:${TELEGRAM_SECRET}` },
      default: { action: 'agent', agent_id: agentId },
    };
  };

  beforeAll(async () => {
    kinds = connectFixtureKinds();
    project = await setupChannelProject({
      prefix: 'chcreated',
      policyActions: ['channels:*', 'formations:*'],
    });
    agentId = await project.createAgent();
    eventBus.on('naturali-engine:event', hear);
  });

  beforeEach(() => {
    heard.length = 0;
  });

  afterAll(() => {
    eventBus.off('naturali-engine:event', hear);
    kinds.disconnect();
  });

  const expectAnnounced = async (channelId: string) => {
    const read = await project.admin.get(`${CHANNELS}/${channelId}`);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toMatchObject({
      type: 'channels.created',
      resourceType: 'channel',
      resourceId: channelId,
      name: read.body.srn,
    });
    expect(JSON.parse(JSON.stringify(heard[0].data))).toEqual(read.body);
    expect(JSON.stringify(heard[0])).not.toContain(TELEGRAM_SECRET);
  };

  test('a create announces the channel as GET answers it', async () => {
    const res = await project.admin
      .post(CHANNELS)
      .send({ project_id: project.projectId, ...telegram() });

    expect(res.status).toBe(201);
    await expectAnnounced(res.body.id);
  });

  test('a channel a formation deploys is announced', async () => {
    const res = await project.admin.post('/api/v1/formations').send({
      project_id: project.projectId,
      name: 'fm-channel-created',
      template: {
        resources: { Line: { type: 'channel', properties: telegram() } },
      },
    });

    expect(res.body.status).toBe('active');
    await expectAnnounced(res.body.resources[0].physical_resource_id);
  });

  test('a connect the provider refuses announces nothing', async () => {
    kinds.refuse('getMe');
    const res = await project.admin
      .post(CHANNELS)
      .send({ project_id: project.projectId, ...telegram() });
    kinds.allow('getMe');

    expect(res.status).toBe(400);
    expect(heard).toEqual([]);
  });

  test('a provision that fails announces nothing', async () => {
    kinds.refuse('setWebhook');
    const res = await project.admin
      .post(CHANNELS)
      .send({ project_id: project.projectId, ...telegram() });
    kinds.allow('setWebhook');

    expect(res.status).toBe(400);
    expect(heard).toEqual([]);
  });
});
