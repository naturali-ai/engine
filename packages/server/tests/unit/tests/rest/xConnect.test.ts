import { bytesToBase64, createChat } from '@xdevplatform/chat-xdk-server';
import { db } from 'src/db';

import { sendHook } from '../../fixtures/channels/channelFlow';
import { startX } from '../../fixtures/channels/xConnections';
import { xDelivery, xDriver } from '../../fixtures/channels/xDriver';
import { xKeyOf } from '../../fixtures/channels/xPeople';
import {
  fakeX,
  X_SECRET,
  xApi,
  xCredentials,
} from '../../fixtures/channels/xProvider';
import { testClient } from '../../testClient';

// The x kind: how it connects a bot, provisions it at X and lets it go, and
// what its webhook takes. `channelFlow.test.ts` drives its conversations.

const CHANNELS = '/api/v1/channels';
const KEYS = 'POST /2/users/{id}/public_keys';
const WEBHOOK = 'POST /2/webhooks';
const SUBSCRIBE = 'POST /2/activity/subscriptions';
const UNDO = [
  'DELETE /2/activity/subscriptions/{id}',
  'DELETE /2/webhooks/{id}',
];

let x: Awaited<ReturnType<typeof startX>>;

beforeAll(async () => {
  x = await startX({ prefix: 'channelx' });
});

afterAll(async () => {
  await x.stop();
});

beforeEach(() => {
  x.reset();
});

afterEach(() => {
  jest.restoreAllMocks();
});

/** Every timeout the code asks for, elapsing a hundred times sooner. */
const hurryTimeouts = (): number[] => {
  const asked: number[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    asked.push(ms);
    return timeout(ms / 100);
  });
  return asked;
};

/** A key pair a bot registered elsewhere, as its owner exported it. */
const exportedKeys = async (args: { botId: string; version: string }) => {
  const chat = await createChat();
  const registration = chat.generateKeypairs().publicKey;
  fakeX.keys.set(args.botId, [xKeyOf({ registration, version: args.version })]);
  return bytesToBase64(chat.exportKeys());
};

describe('POST /channels', () => {
  test('provisions the webhook, the subscription and the chat key from the credentials alone', async () => {
    const botId = x.nextBot();
    const res = await x.connect({ credentials: xCredentials(botId) });

    expect(res.status).toBe(201);
    const version = fakeX.keys.get(botId)?.[0].public_key_version;
    expect(res.body).toMatchObject({
      kind: 'x',
      active: true,
      has_credential: true,
      warnings: [],
    });
    expect(res.body.config).toEqual({
      bot_user_id: botId,
      username: `bot${botId}`,
      chat_key_version: version,
    });
    expect(x.checks).toEqual([true]);
    expect([...fakeX.webhooks]).toEqual([
      [
        expect.any(String),
        `https://engine.example.com/hooks/channels/x/${res.body.id}`,
      ],
    ]);
    const [webhookId] = fakeX.webhooks.keys();
    expect(
      x.provider.requests.find(({ method }) => {
        return method === SUBSCRIBE;
      })?.payload
    ).toEqual({
      event_type: 'chat.received',
      filter: { user_id: botId },
      webhook_id: webhookId,
    });
    // The key last: a failure before it spends none of the day's few.
    expect(x.methods().at(-1)).toBe(KEYS);
  });

  test('keeps the keys encrypted, and shows no credential in a response or a row', async () => {
    const { botId, channelId } = await x.connected();
    const { config, credentials, row } = await x.stored(channelId);

    expect(credentials).toEqual({
      ...xCredentials(botId),
      chat_private_keys: expect.any(String),
    });
    expect(config).toEqual({
      bot_user_id: botId,
      username: `bot${botId}`,
      chat_key_version: expect.any(String),
      webhook_id: expect.any(String),
      subscription_id: expect.any(String),
      pending_public_key: null,
    });
    const read = await x.project.admin.get(`${CHANNELS}/${channelId}`);
    for (const shown of [row, read.text]) {
      expect(shown).not.toContain(X_SECRET);
      expect(shown).not.toContain(String(credentials.chat_private_keys));
    }
  });

  test('adopts a key the bot registered already, and registers none', async () => {
    const botId = x.nextBot();
    const keys = await exportedKeys({ botId, version: '42' });
    const res = await x.connect({
      config: { chat_key_version: '42' },
      credentials: { ...xCredentials(botId), chat_private_keys: keys },
    });

    expect(res.status).toBe(201);
    expect(res.body.config.chat_key_version).toBe('42');
    expect(x.methods()).not.toContain(KEYS);
    const { credentials } = await x.stored(res.body.id);
    expect(credentials.chat_private_keys).toBe(keys);
  });

  test.each([
    ['another version', { version: '7', keys: null }],
    ['another key', { version: '42', keys: 'fresh' }],
    [
      'no key at all',
      { version: '42', keys: Buffer.from('short').toString('base64') },
    ],
    ['no base64', { version: '42', keys: '%%%' }],
  ])('refuses a chat key that is %s', async (_name, sent) => {
    const botId = x.nextBot();
    const own = await exportedKeys({ botId, version: '42' });
    const fresh = await createChat();
    fresh.generateKeypairs();
    const keys =
      sent.keys === 'fresh' ? bytesToBase64(fresh.exportKeys()) : sent.keys;
    const before = await db.Channel.count();
    const res = await x.connect({
      config: { chat_key_version: sent.version },
      credentials: { ...xCredentials(botId), chat_private_keys: keys ?? own },
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      meta: { field: 'credentials.chat_private_keys' },
    });
    expect(res.text).not.toContain(own);
    expect(await db.Channel.count()).toBe(before);
    expect(x.methods()).not.toContain(WEBHOOK);
  });

  test.each([
    ['credentials.bot_token', { bot_token: undefined }, {}],
    ['credentials.consumer_key', { consumer_key: '' }, {}],
    ['credentials.consumer_secret', { consumer_secret: 7 }, {}],
    ['credentials.chat_private_keys', {}, { chat_key_version: '42' }],
    ['config.chat_key_version', { chat_private_keys: 'a2V5' }, {}],
    ['credentials.chat_private_key', { chat_private_key: 'a2V5' }, {}],
    ['config.key_version', {}, { key_version: '42' }],
  ])(
    'names %s when it is missing, malformed or unknown',
    async (field, credentials, config) => {
      const res = await x.connect({
        config,
        credentials: { ...xCredentials(x.nextBot()), ...credentials },
      });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        meta: { field },
      });
      expect(x.methods()).toEqual([]);
    }
  );

  test('refuses a bot token X does not take, before anything is provisioned', async () => {
    const res = await x.connect({
      credentials: {
        ...xCredentials(x.nextBot()),
        bot_token: `bad${X_SECRET}`,
      },
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'CHANNEL_CREDENTIALS_REJECTED',
      meta: { field: 'credentials.bot_token' },
    });
    expect(res.text).not.toContain(X_SECRET);
    expect(x.methods()).toEqual(['GET /2/users/me']);
  });

  test('refuses a consumer key pair X does not take', async () => {
    const res = await x.connect({
      credentials: {
        ...xCredentials(x.nextBot()),
        consumer_secret: `other${X_SECRET}`,
      },
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'CHANNEL_CREDENTIALS_REJECTED',
      meta: { field: 'credentials.consumer_secret' },
    });
    expect(res.text).not.toContain(X_SECRET);
  });

  test('is 502 while X is down', async () => {
    x.refusals.set('GET /2/users/me', { status: 503, body: {} });
    const res = await x.connect({ credentials: xCredentials(x.nextBot()) });

    expect(res.status).toBe(502);
    expect(res.body.error).toMatchObject({
      code: 'CHANNEL_PROVIDER_UNAVAILABLE',
      meta: { provider_status: 503 },
    });
  });

  test.each([
    ['is down', { status: 503, body: {} }],
    ['answers without end', { body: Buffer.alloc(5 * 1024 * 1024, 'a') }],
  ])('is 502 when X %s as the key is checked', async (_name, answer) => {
    const botId = x.nextBot();
    const keys = await exportedKeys({ botId, version: '42' });
    x.refusals.set('GET /2/users/{id}/public_keys', answer);
    const res = await x.connect({
      config: { chat_key_version: '42' },
      credentials: { ...xCredentials(botId), chat_private_keys: keys },
    });

    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('CHANNEL_PROVIDER_UNAVAILABLE');
    expect(res.text).not.toContain(keys);
  });

  test('a bot connects one channel', async () => {
    const { botId } = await x.connected();
    const { size } = fakeX.webhooks;
    const res = await x.connect({ credentials: xCredentials(botId) });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CHANNEL_ALREADY_CONNECTED');
    expect(fakeX.webhooks.size).toBe(size);
  });

  test('is refused where the deployment has no public URL', async () => {
    const url = process.env.NATURALI_ENGINE_BASE_URL;
    delete process.env.NATURALI_ENGINE_BASE_URL;
    const res = await x.connect({ credentials: xCredentials(x.nextBot()) });
    process.env.NATURALI_ENGINE_BASE_URL = url;

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('UNKNOWN_CHANNEL_KIND');
    expect(x.methods()).toEqual([]);
  });
});

describe('provisioning', () => {
  test.each([
    ['the webhook', WEBHOOK, []],
    ['the subscription', SUBSCRIBE, UNDO.slice(1)],
    ['the chat key', KEYS, UNDO],
  ])(
    '%s refused leaves nothing here or at X',
    async (_name, method, undone) => {
      const before = await db.Channel.count();
      x.refusals.set(method, { status: 403, body: {} });
      const res = await x.connect({ credentials: xCredentials(x.nextBot()) });

      expect(res.status).toBe(502);
      expect(res.body.error).toMatchObject({
        code: 'CHANNEL_PROVISIONING_FAILED',
        meta: { provider_status: 403 },
      });
      expect(await db.Channel.count()).toBe(before);
      expect(
        x.methods().filter((sent) => {
          return sent.startsWith('DELETE');
        })
      ).toEqual(undone);
      expect(fakeX.webhooks.size + fakeX.subscriptions.size).toBe(0);
    }
  );

  test('says why X refused, without a credential X repeats', async () => {
    const botId = x.nextBot();
    const { bot_token: token } = xCredentials(botId);
    x.refusals.set(SUBSCRIBE, {
      status: 403,
      body: { detail: `${token} may not subscribe` },
    });
    const res = await x.connect({ credentials: xCredentials(botId) });

    expect(res.body.error.message).toContain('may not subscribe');
    expect(res.text).not.toContain(X_SECRET);
  });

  test('a spent budget of key registrations is 429', async () => {
    x.refusals.set(KEYS, {
      status: 429,
      headers: { 'x-user-limit-24hour-reset': '1794495331' },
      body: {},
    });
    const res = await x.connect({ credentials: xCredentials(x.nextBot()) });

    expect(res.status).toBe(429);
    expect(res.body.error).toMatchObject({
      code: 'CHANNEL_KEY_REGISTRATION_LIMITED',
      meta: { reset_at: new Date(1_794_495_331_000).toISOString() },
    });
    expect(fakeX.webhooks.size + fakeX.subscriptions.size).toBe(0);
  });

  test('keeps a key X registered in an answer that was lost', async () => {
    const botId = x.nextBot();
    x.refusals.set(KEYS, (request) => {
      void xApi.answer(request);
      return { status: 503, body: {} };
    });
    const res = await x.connect({ credentials: xCredentials(botId) });

    expect(res.status).toBe(201);
    expect(res.body.config.chat_key_version).toBe(
      fakeX.keys.get(botId)?.[0].public_key_version
    );
  });

  test('deletes the webhooks of channels that no longer exist, and no other', async () => {
    const { channelId } = await x.connected();
    const hook = (id: string) => {
      return `https://engine.example.com/hooks/channels/x/${id}`;
    };
    fakeX.webhooks.set('orphan', hook('chan_gone'));
    fakeX.webhooks.set(
      'foreign',
      'https://example.com/hooks/channels/x/chan_gone'
    );
    x.provider.requests.length = 0;
    await x.connected();

    expect([...fakeX.webhooks.keys()]).not.toContain('orphan');
    expect([...fakeX.webhooks.keys()]).toContain('foreign');
    expect([...fakeX.webhooks.values()]).toContain(hook(channelId));
    const methods = x.methods();
    expect(methods.indexOf('DELETE /2/webhooks/{id}')).toBeLessThan(
      methods.indexOf(WEBHOOK)
    );
  });

  test('a list of webhooks X does not give stops nothing', async () => {
    x.refusals.set('GET /2/webhooks', { status: 503, body: {} });
    await expect(x.connected()).resolves.toMatchObject({
      channelId: expect.stringMatching(/^chan_/),
    });
  });
});

describe('a slow X', () => {
  test('is given up on while connecting, within one budget for every call', async () => {
    const asked = hurryTimeouts();
    x.hanging.add('POST /oauth2/token');
    const before = await db.Channel.count();
    const res = await x.connect({ credentials: xCredentials(x.nextBot()) });

    expect(res.status).toBe(502);
    expect(res.body.error).toMatchObject({
      code: 'CHANNEL_PROVIDER_UNAVAILABLE',
      meta: { provider_status: null },
    });
    expect(Math.max(...asked)).toBeLessThanOrEqual(10_000);
    expect(await db.Channel.count()).toBe(before);
  });

  test('is given up on while provisioning, and what it registered is taken back', async () => {
    const asked = hurryTimeouts();
    x.hanging.add(KEYS);
    const before = await db.Channel.count();
    const res = await x.connect({ credentials: xCredentials(x.nextBot()) });

    expect(res.status).toBe(502);
    expect(Math.max(...asked)).toBeLessThanOrEqual(30_000);
    expect(await db.Channel.count()).toBe(before);
    expect(fakeX.webhooks.size + fakeX.subscriptions.size).toBe(0);
  });

  test('a webhook registered in an answer that never came is taken back', async () => {
    hurryTimeouts();
    x.hanging.add(WEBHOOK);
    fakeX.webhooks.clear();
    const botId = x.nextBot();
    const pending = x
      .connect({ credentials: xCredentials(botId) })
      .then((res) => {
        return res;
      });
    // X took the registration, though its answer is lost.
    while (!x.methods().includes(WEBHOOK)) {
      await new Promise(setImmediate);
    }
    const [sent] = x.provider.requests.filter(({ method }) => {
      return method === WEBHOOK;
    });
    fakeX.webhooks.set('lost', String(Object(sent.payload).url));

    expect((await pending).status).toBe(502);
    expect(fakeX.webhooks.size).toBe(0);
  });
});

describe('PATCH /channels/{channel_id}', () => {
  const patch = (channelId: string, body: Record<string, unknown>) => {
    return x.project.admin.patch(`${CHANNELS}/${channelId}`).send(body);
  };

  test('replaces the bot token and keeps every key', async () => {
    const { botId, channelId } = await x.connected();
    const before = await x.stored(channelId);
    const token = `xbot-${botId}-again${X_SECRET}`;
    x.provider.requests.length = 0;
    const res = await patch(channelId, { credentials: { bot_token: token } });

    expect(res.status).toBe(200);
    expect(res.text).not.toContain(token);
    const after = await x.stored(channelId);
    expect(after.credentials).toEqual({
      ...before.credentials,
      bot_token: token,
    });
    expect(after.config).toEqual(before.config);
    expect(x.methods()).toEqual(['GET /2/users/me']);
  });

  test('refuses the token of another bot', async () => {
    const { channelId } = await x.connected();
    const res = await patch(channelId, {
      credentials: { bot_token: xCredentials(x.nextBot()).bot_token },
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      meta: { field: 'credentials.bot_token' },
    });
  });

  test('takes the rotated key pair of the app that holds its webhook', async () => {
    const { botId, channelId } = await x.connected();
    const pair = {
      consumer_key: `xkey-${botId}-rotated`,
      consumer_secret: `xconsumer-${botId}-rotated${X_SECRET}`,
    };
    const res = await patch(channelId, { credentials: pair });
    expect(res.status).toBe(200);
    expect((await x.stored(channelId)).credentials).toMatchObject(pair);

    x.refusals.set('GET /2/webhooks', { status: 503, body: {} });
    const other = {
      ...pair,
      consumer_secret: `xconsumer-${botId}-3${X_SECRET}`,
    };
    const down = await patch(channelId, { credentials: other });
    expect(down.status).toBe(502);
    x.refusals.clear();

    fakeX.webhooks.clear();
    const foreign = await patch(channelId, {
      credentials: {
        ...pair,
        consumer_secret: `xconsumer-${botId}-2${X_SECRET}`,
      },
    });
    expect(foreign.status).toBe(400);
    expect(foreign.body.error.meta.field).toBe('credentials.consumer_key');
  });

  test('takes the full desired state again, and refuses another chat key', async () => {
    const { channelId } = await x.connected();
    const stored = await x.stored(channelId);
    const read = await x.project.admin.get(`${CHANNELS}/${channelId}`);
    const same = await patch(channelId, {
      config: read.body.config,
      credentials: stored.credentials,
    });
    expect(same.status).toBe(200);

    for (const body of [
      { config: { chat_key_version: 'other' } },
      { credentials: { chat_private_keys: 'b3RoZXI=' } },
    ]) {
      const other = await patch(channelId, body);
      expect(other.status).toBe(400);
      expect(other.body.error.code).toBe('VALIDATION_FAILED');
    }
    expect((await x.stored(channelId)).credentials).toEqual(stored.credentials);
  });

  test('disables and enables it without calling X', async () => {
    const { channelId } = await x.connected();
    x.provider.requests.length = 0;
    for (const active of [false, true]) {
      const res = await patch(channelId, { active });
      expect(res.body.active).toBe(active);
    }
    expect(x.methods()).toEqual([]);
  });
});

describe('DELETE /channels/{channel_id}', () => {
  test('removes the subscription and the webhook', async () => {
    const { channelId } = await x.connected();
    x.provider.requests.length = 0;
    const res = await x.project.admin.delete(`${CHANNELS}/${channelId}`);

    expect(res.status).toBe(204);
    expect(x.methods()).toEqual(['POST /oauth2/token', ...UNDO]);
    expect(fakeX.webhooks.size + fakeX.subscriptions.size).toBe(0);
  });

  test('removes the webhook though X refuses to delete the subscription', async () => {
    const { channelId } = await x.connected();
    x.refusals.set(UNDO[0], { status: 403, body: {} });
    const res = await x.project.admin.delete(`${CHANNELS}/${channelId}`);

    expect(res.status).toBe(204);
    expect(fakeX.webhooks.size).toBe(0);
  });
});

describe('/hooks/channels/x/{channel_id}', () => {
  const received = async (channelId: string) => {
    const { dbId } = await x.stored(channelId);
    return db.ChannelInbound.findAll({
      where: { channelId: dbId },
    });
  };

  test('answers the challenge of a known channel alone', async () => {
    const { channelId } = await x.connected();
    const challenge = (id: string) => {
      return testClient.get(`/hooks/channels/x/${id}?crc_token=challenge`);
    };

    const known = await challenge(channelId);
    expect(known.status).toBe(200);
    expect(known.body.response_token).toMatch(/^sha256=/);
    expect((await challenge('chan_missing')).status).toBe(404);
    const bare = await testClient.get(`/hooks/channels/x/${channelId}`);
    expect(bare.status).toBe(400);
  });

  test('stores a signed event as it came, neither decrypting it nor calling X', async () => {
    const { botId, channelId } = await x.connected();
    const request = await xDriver.message({
      account: Number(botId),
      channelId,
      person: 7,
      text: 'the secret plan',
      id: 1,
    });
    x.provider.requests.length = 0;

    expect((await sendHook(request)).status).toBe(200);
    expect((await sendHook(request)).status).toBe(200);

    expect(x.methods()).toEqual([]);
    const rows = await received(channelId);
    expect(rows).toHaveLength(1);
    expect(rows[0].raw).toEqual(JSON.parse(request.body).data.payload);
    expect(JSON.stringify(rows[0].raw)).not.toContain('the secret plan');
  });

  test('refuses a delivery the app did not sign', async () => {
    const { botId, channelId } = await x.connected();
    const signed = xDelivery({ botId, channelId, payload: {} });
    const other = xDelivery({ botId: '999', channelId, payload: {} });

    for (const headers of [{}, other.headers]) {
      const res = await sendHook({ ...signed, headers });
      expect(res.status).toBe(401);
    }
    expect(await received(channelId)).toEqual([]);
  });

  test('takes nothing from a test event, another type, its own message or a partial one', async () => {
    const { botId, channelId } = await x.connected();
    const payload = {
      conversation_id: `7:${botId}`,
      sender_id: '7',
      encoded_event: 'AAAA',
    };
    const deliveries = [
      { payload, data: { test: true } },
      { payload, data: { event_type: 'chat.sent' } },
      { payload: { ...payload, sender_id: botId } },
      { payload: { ...payload, encoded_event: undefined } },
    ];

    for (const delivery of deliveries) {
      const res = await sendHook(xDelivery({ botId, channelId, ...delivery }));
      expect(res.status).toBe(200);
    }
    expect(await received(channelId)).toEqual([]);
  });
});
