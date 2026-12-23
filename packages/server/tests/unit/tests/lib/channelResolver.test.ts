import { db } from 'src/db';
import type { InboundMessage } from 'src/lib/channelDefinition';
import { channelAuthority } from 'src/lib/channelGrant';
import { channelGrantDocument } from 'src/lib/channelGrantDocument';
import { channelDefinition } from 'src/lib/channelRegistry';
import { resolveChannelAction } from 'src/lib/channelResolver';

import {
  connectFixtureKinds,
  setupChannelProject,
} from '../../fixtures/channels/connectedKinds';

// No route handles a provider's message, so what answers one and under which
// authority have no REST entry point: a `lib/` test per the keep-list rule.

type Project = Awaited<ReturnType<typeof setupChannelProject>>;

let kinds: ReturnType<typeof connectFixtureKinds>;
let project: Project;
let agentId: string;
let update = 0;

/** A documented Telegram update, its `message` fields over a private chat's. */
const telegramMessage = async (
  message: Record<string, unknown> = {}
): Promise<InboundMessage> => {
  update += 1;
  const parsed = await channelDefinition('telegram').parse({
    channel: { id: 'chan_1', config: {}, credentials: {} },
    raw: {
      update_id: update,
      message: {
        message_id: update,
        from: { id: 42, is_bot: false, first_name: 'Ana', username: 'ana' },
        chat: { id: 42, type: 'private' },
        date: 1_700_000_000,
        text: 'Hi',
        ...message,
      },
    },
  });
  if (parsed?.type !== 'message') throw new Error('not a message');
  return parsed;
};

const GROUP = { id: -100, type: 'supergroup', title: 'Team' };

const addressOf = (identifier: string) => {
  return db.Address.findOne({ where: { identifier } });
};

const resolve = async (args: {
  channelId: string;
  message: InboundMessage;
}) => {
  const { message } = args;
  const channel = await db.Channel.findOne({
    where: { publicId: args.channelId },
    rejectOnEmpty: true,
  });
  const definition = channelDefinition(channel.kind);
  const surface = definition.surfaces.find(({ name }) => {
    return name === message.surface;
  });
  return resolveChannelAction({
    definition,
    channel,
    surface: message.surface,
    address: await addressOf(
      `telegram:${surface?.place.prefix}:${message.place}`
    ),
    attributes: message.attributes,
    senderIdentifier: `telegram:dm:${message.author.id}`,
  });
};

const textOf = async (args: { channelId: string; message: InboundMessage }) => {
  const { action, source } = await resolve(args);
  return { source, text: action.text };
};

const createRoute = (body: Record<string, unknown>) => {
  return project.post('/api/v1/channel-routes', {
    action: 'message',
    ...body,
  });
};

beforeAll(async () => {
  kinds = connectFixtureKinds();
  project = await setupChannelProject({
    prefix: 'resolver',
    policyActions: [],
  });
  agentId = await project.createActingAgent();
});

afterAll(() => {
  kinds.disconnect();
});

describe('resolveChannelAction', () => {
  let channelId: string;

  beforeEach(async () => {
    channelId = await project.createTelegramChannel({ agentId });
  });

  test('is the channel’s default when nothing decides', async () => {
    const resolved = await resolve({
      channelId,
      message: await telegramMessage(),
    });

    expect(resolved).toMatchObject({
      source: 'default',
      routeId: null,
      action: { action: 'agent', agent_id: agentId },
    });
  });

  test('creates nothing', async () => {
    const before = await Promise.all([db.Address.count(), db.Actor.count()]);
    await createRoute({
      channel_id: channelId,
      match: { sender_has_identity: 'x' },
      text: 'x',
    });
    await resolve({ channelId, message: await telegramMessage() });

    expect(await Promise.all([db.Address.count(), db.Actor.count()])).toEqual(
      before
    );
  });

  test('prefers more predicates, then a named surface, then priority, then age', async () => {
    const message = await telegramMessage();
    const expectText = async (text: string) => {
      expect(await textOf({ channelId, message })).toEqual({
        source: 'route',
        text,
      });
    };
    await createRoute({ channel_id: channelId, text: 'any', priority: 9 });
    await expectText('any');
    await createRoute({ channel_id: channelId, surface: 'dm', text: 'dm' });
    await expectText('dm');
    await createRoute({
      channel_id: channelId,
      match: { address_known: false },
      text: 'stranger',
    });
    await expectText('stranger');
    await createRoute({
      channel_id: channelId,
      match: { sender_username: 'ana' },
      priority: 1,
      text: 'ana',
    });
    await expectText('ana');
    await createRoute({
      channel_id: channelId,
      match: { sender_lacks_identity: 'x' },
      priority: 1,
      text: 'later',
    });
    await expectText('ana');
  });

  test('reads neither an inactive route, another surface’s, nor one whose match fails', async () => {
    await createRoute({
      channel_id: channelId,
      surface: 'dm',
      active: false,
      text: 'off',
    });
    await createRoute({ channel_id: channelId, surface: 'group', text: 'grp' });
    await createRoute({
      channel_id: channelId,
      match: { sender_username: 'bia' },
      text: 'bia',
    });

    const { source } = await resolve({
      channelId,
      message: await telegramMessage(),
    });
    expect(source).toBe('default');
  });

  test('an address that decides wins over every route', async () => {
    await createRoute({
      channel_id: channelId,
      match: { sender_username: 'ana' },
      text: 'route',
    });
    const address = await project.post('/api/v1/addresses', {
      project_id: project.projectId,
      identifier: 'telegram:dm:42',
      action: 'message',
      text: 'address',
    });
    const message = await telegramMessage();
    expect(await textOf({ channelId, message })).toEqual({
      source: 'address',
      text: 'address',
    });

    await project.admin
      .patch(`/api/v1/addresses/${address}`)
      .send({ action: null });
    expect(await textOf({ channelId, message })).toEqual({
      source: 'route',
      text: 'route',
    });
  });

  test('knows the sender by the actor of their own address, in a group too', async () => {
    const actorId = await project.post('/api/v1/actors', {
      project_id: project.projectId,
      name: 'Bia',
      external_id: 'x:7',
    });
    await project.post('/api/v1/addresses', {
      project_id: project.projectId,
      identifier: 'telegram:dm:7',
      actor_id: actorId,
    });
    await createRoute({
      channel_id: channelId,
      surface: 'group',
      match: { sender_has_identity: 'x' },
      text: 'linked',
    });
    const from = (id: number) => {
      return telegramMessage({
        chat: GROUP,
        from: { id, is_bot: false, first_name: 'Someone' },
      });
    };

    expect(await textOf({ channelId, message: await from(7) })).toEqual({
      source: 'route',
      text: 'linked',
    });
    expect((await resolve({ channelId, message: await from(8) })).source).toBe(
      'default'
    );
  });
});

describe('channelAuthority', () => {
  const authorityFor = async (args: { channelId: string; agentId: string }) => {
    const channel = await db.Channel.findOne({
      where: { publicId: args.channelId },
      rejectOnEmpty: true,
    });
    return channelAuthority({ channel, agentId: args.agentId });
  };

  test('allows the agents its default, routes and addresses name, and no other', async () => {
    const byRoute = await project.createActingAgent();
    const byIdleRoute = await project.createActingAgent();
    const byAddress = await project.createActingAgent();
    const unnamed = await project.createActingAgent();
    const channelId = await project.createTelegramChannel({ agentId });
    const route = (body: Record<string, unknown>) => {
      return createRoute({ channel_id: channelId, action: 'agent', ...body });
    };
    await route({ surface: 'dm', agent_id: byRoute });
    await route({ surface: 'group', agent_id: byIdleRoute, active: false });
    await project.post('/api/v1/addresses', {
      project_id: project.projectId,
      identifier: 'telegram:dm:990',
      action: 'agent',
      agent_id: byAddress,
    });

    for (const id of [agentId, byRoute, byAddress]) {
      const authority = await authorityFor({ channelId, agentId: id });
      expect(authority.grant).toMatchObject({
        holder: 'resource',
        carrier: 'channels',
        id: channelId,
      });
    }
    for (const id of [byIdleRoute, unnamed]) {
      await expect(
        authorityFor({ channelId, agentId: id })
      ).rejects.toMatchObject({ code: 'ACTION_NOT_HELD' });
    }
  });

  test('allows starting an agent and nothing in a session', async () => {
    const channelId = await project.createTelegramChannel({ agentId });
    const document = await channelGrantDocument(channelId);

    const actions = document?.statement.flatMap(({ action }) => {
      return action;
    });
    expect([...new Set(actions)]).toEqual(['agents:CreateAgentGeneration']);
  });

  test('follows the channel: an agent it stops naming is refused at once', async () => {
    const next = await project.createActingAgent();
    const channelId = await project.createTelegramChannel({ agentId });
    const res = await project.admin
      .patch(`/api/v1/channels/${channelId}`)
      .send({ default: { action: 'agent', agent_id: next } });
    expect(res.status).toBe(200);

    await expect(
      authorityFor({ channelId, agentId: next })
    ).resolves.toBeDefined();
    await expect(authorityFor({ channelId, agentId })).rejects.toMatchObject({
      code: 'ACTION_NOT_HELD',
    });
  });
});
