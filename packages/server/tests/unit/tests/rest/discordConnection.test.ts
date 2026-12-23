import { db } from 'src/db';

import {
  connectFixtureKinds,
  setupChannelProject,
} from '../../fixtures/channels/connectedKinds';
import {
  type DiscordServer,
  startDiscordServer,
} from '../../fixtures/channels/discordServer';
import { secretSentinel } from '../../fixtures/secretSentinel';

// Connecting a Discord application: what Discord is asked, and what is kept.

const SECRET = secretSentinel({ label: 'discord' });
const CHANNELS = '/api/v1/channels';

let kinds: ReturnType<typeof connectFixtureKinds>;
let discord: DiscordServer;
let project: Awaited<ReturnType<typeof setupChannelProject>>;
let agentId: string;
let application = 30_000;

beforeAll(async () => {
  process.env.CHANNEL_WORKER_DISABLED = 'true';
  kinds = connectFixtureKinds();
  discord = await startDiscordServer({ call: kinds.call });
  project = await setupChannelProject({
    prefix: 'discordconnect',
    policyActions: [],
  });
  agentId = await project.createAgent();
});

afterAll(async () => {
  delete process.env.CHANNEL_WORKER_DISABLED;
  await discord.close();
  kinds.disconnect();
});

beforeEach(() => {
  application += 1;
  discord.requests.length = 0;
  discord.overrides.clear();
});

const tokenOf = (id: number) => {
  return `${id}.${SECRET}`;
};

const create = (body: Record<string, unknown> = {}) => {
  return project.admin.post(CHANNELS).send({
    project_id: project.projectId,
    kind: 'discord',
    credentials: { bot_token: tokenOf(application) },
    default: { action: 'agent', agent_id: agentId },
    ...body,
  });
};

const credentialsOf = async (channelId: string) => {
  const { channelRecords, connectedChannel } =
    await import('src/lib/channelRecords');
  return connectedChannel(await channelRecords.getByPublicId({ id: channelId }))
    .credentials;
};

/** Discord takes the request and never answers it. */
const neverAnswer = () => {
  discord.overrides.set('GET /applications/@me', () => {
    return new Promise(() => {});
  });
};

describe('POST /channels', () => {
  test('connects the application of the token, direct messages alone', async () => {
    const res = await create();

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      kind: 'discord',
      has_credential: true,
      connection_error: null,
      config: {
        application_id: String(application),
        modes: { dms: true, mention_threads: false },
      },
    });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(await credentialsOf(res.body.id)).toEqual({
      bot_token: tokenOf(application),
    });
  });

  test('takes the application the token is of, and no other', async () => {
    const config = { application_id: String(application) };
    expect((await create({ config })).status).toBe(201);

    const other = await create({ config: { application_id: '1' } });
    expect(other.status).toBe(400);
    expect(other.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      meta: { field: 'config.application_id' },
    });
  });

  test('refuses a second channel of one application', async () => {
    expect((await create()).status).toBe(201);
    const again = await create();

    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('CHANNEL_ALREADY_CONNECTED');
  });

  test('refuses a token Discord rejects, and stores nothing', async () => {
    const token = `${application}.revoked${SECRET}`;
    const res = await create({ credentials: { bot_token: token } });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'CHANNEL_CREDENTIALS_REJECTED',
      meta: { field: 'credentials.bot_token' },
    });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(
      await db.Channel.count({ where: { routingKey: String(application) } })
    ).toBe(0);
  });

  test.each([
    ['fails', { status: 503, body: {} }],
    ['answers nothing readable', { status: 200, body: 'hello' }],
    ['answers without end', { status: 200, body: 'x'.repeat(3 * 1024 ** 2) }],
  ])('is 502 when Discord %s', async (_, answer) => {
    discord.overrides.set('GET /applications/@me', () => {
      return answer;
    });
    const res = await create();

    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('CHANNEL_PROVIDER_UNAVAILABLE');
  });

  test('gives a slow Discord up early, under a quota too', async () => {
    const quota = await project.admin.post('/api/v1/quotas').send({
      project_id: project.projectId,
      scope: 'project',
      metric: 'channels',
      window: 'current',
      limit: 1000,
    });
    expect(quota.status).toBe(201);
    neverAnswer();
    const startedAt = Date.now();
    const res = await create();
    await project.admin.delete(`/api/v1/quotas/${quota.body.id}`);

    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('CHANNEL_PROVIDER_UNAVAILABLE');
    expect(Date.now() - startedAt).toBeLessThan(8000);
  }, 15_000);

  test.each([
    ['no token', { credentials: {} }, 'credentials.bot_token'],
    [
      'another credential',
      { credentials: { bot_token: 'x', token: SECRET } },
      'credentials',
    ],
    ['another setting', { config: { guild: '1' } }, 'config'],
    ['modes of no kind', { config: { modes: 'all' } }, 'config.modes'],
    ['another mode', { config: { modes: { groups: true } } }, 'config.modes'],
    [
      'a mode that is no boolean',
      { config: { modes: { dms: 'yes' } } },
      'config.modes.dms',
    ],
    ['every mode off', { config: { modes: { dms: false } } }, 'config.modes'],
    [
      'an application that is no text',
      { config: { application_id: 5 } },
      'config.application_id',
    ],
  ])('refuses %s before asking Discord', async (_, body, field) => {
    const res = await create(body);

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      meta: { field },
    });
    expect(JSON.stringify(res.body)).not.toContain(SECRET);
    expect(discord.requests).toEqual([]);
  });
});

describe('PATCH /channels/{channel_id}', () => {
  const patch = async (id: string, body: Record<string, unknown>) => {
    return project.admin.patch(`${CHANNELS}/${id}`).send(body);
  };

  test('turns one mode on and keeps the other and the token', async () => {
    const { id } = (await create()).body;
    discord.requests.length = 0;
    const res = await patch(id, {
      config: { modes: { mention_threads: true } },
    });

    expect(res.status).toBe(200);
    expect(res.body.config.modes).toEqual({ dms: true, mention_threads: true });
    expect(discord.requests).toEqual([]);
    expect(await credentialsOf(id)).toEqual({
      bot_token: tokenOf(application),
    });
  });

  test('keeps the token there was when Discord does not take the new one', async () => {
    const { id } = (await create()).body;
    const stored = await credentialsOf(id);

    const rejected = await patch(id, {
      credentials: { bot_token: `${application}.revoked` },
    });
    expect(rejected.body.error.code).toBe('CHANNEL_CREDENTIALS_REJECTED');
    const ofAnother = await patch(id, {
      credentials: { bot_token: `1.${SECRET}` },
    });
    expect(ofAnother.status).toBe(400);
    expect(await credentialsOf(id)).toEqual(stored);

    const token = `${application}.rotated`;
    expect(
      (await patch(id, { credentials: { bot_token: token } })).status
    ).toBe(200);
    expect(await credentialsOf(id)).toEqual({ bot_token: token });
  });

  test('refuses to become another application’s', async () => {
    const { id } = (await create()).body;
    const res = await patch(id, { config: { application_id: '1' } });

    expect(res.status).toBe(400);
  });
});

test('a route on a surface the modes turn off is warned of', async () => {
  const { id } = (await create()).body;
  const route = async (surface: string) => {
    const res = await project.admin.post('/api/v1/channel-routes').send({
      channel_id: id,
      surface,
      match: {},
      action: 'silence',
    });
    expect(res.status).toBe(201);
    return res.body.warnings;
  };

  expect(await route('dm')).toEqual([]);
  expect(await route('guild_thread')).toMatchObject([
    { code: 'unreachable_surface' },
  ]);
});

test('DELETE /channels/{channel_id} asks Discord for nothing', async () => {
  const { id } = (await create()).body;
  discord.requests.length = 0;

  expect((await project.admin.delete(`${CHANNELS}/${id}`)).status).toBe(204);
  expect(discord.requests).toEqual([]);
});

test('GET /channel-kinds describes it', async () => {
  const res = await project.admin.get('/api/v1/channel-kinds');
  const kind = res.body.data.find((candidate: { kind: string }) => {
    return candidate.kind === 'discord';
  });

  expect(kind.surfaces).toEqual([
    {
      name: 'dm',
      title: 'Direct message',
      audience: 'one',
      place_prefix: 'dm',
    },
    {
      name: 'guild_thread',
      title: 'Server thread',
      audience: 'many',
      place_prefix: 'channel',
    },
  ]);
});
