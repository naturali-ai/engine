import createDebug from 'debug';
import { db } from 'src/db';
import { decryptStoredSecret } from 'src/lib/secrets';

import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import {
  EXCHANGED_TOKEN,
  OWNER_WABA,
  WHATSAPP_APP_SECRET,
} from '../../fixtures/channels/graphApi';
import type { ApiAnswer } from '../../fixtures/channels/providerPayload';
import { secretSentinel } from '../../fixtures/secretSentinel';

// Connecting, updating and disconnecting a WhatsApp number, against a Graph API
// of this file's own.

const CHANNELS = '/api/v1/channels';
const TOKEN = secretSentinel({ label: 'wa-pasted' });
const SENT_WABA = '105555555555555';

type Body = Record<string, unknown>;

let flow: Awaited<ReturnType<typeof startChannelFlow>>;
let sequence = 0;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'waconnect' });
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
  sequence += 1;
});

afterEach(() => {
  jest.restoreAllMocks();
});

const numberOf = (offset = 0) => {
  return String(200000000000000 + sequence * 100 + offset);
};

const create = (
  args: { config?: Body; credentials?: Body; body?: Body } = {}
) => {
  return flow.project.admin.post(CHANNELS).send({
    project_id: flow.project.projectId,
    kind: 'whatsapp',
    config: { phone_number_id: numberOf(), ...args.config },
    credentials: args.credentials ?? { access_token: TOKEN },
    default: { action: 'silence' },
    ...args.body,
  });
};

const signup = (args: { config?: Body; credentials?: Body } = {}) => {
  return create({
    config: {
      credential_source: 'embedded_signup',
      waba_id: SENT_WABA,
      ...args.config,
    },
    credentials: args.credentials ?? { code: 'AQD-signup-code' },
  });
};

const calls = () => {
  return flow.apiRequests.map(({ path, verb }) => {
    return `${verb} ${path}`;
  });
};

const refuseGet = (answer: ApiAnswer) => {
  flow.answerApiWith(({ verb }) => {
    return verb === 'GET' ? answer : undefined;
  });
};

const rowOf = (id: string) => {
  return db.Channel.findOne({ where: { publicId: id }, rejectOnEmpty: true });
};

const storedCredentials = async (id: string): Promise<unknown> => {
  const { encryptedCredentials } = await rowOf(id);
  return JSON.parse(
    decryptStoredSecret({ stored: encryptedCredentials ?? '', label: 'test' })
  );
};

const connected = async (response: ReturnType<typeof create>) => {
  const res = await response;
  expect(res.status).toBe(201);
  flow.apiRequests.length = 0;
  return res.body.id as string;
};

const expectNothingStored = async () => {
  expect(await db.Channel.count({ where: { routingKey: numberOf() } })).toBe(0);
};

describe('a pasted token', () => {
  test('connects the number it controls, and is stored on the channel alone', async () => {
    const res = await create({ config: { waba_id: SENT_WABA } });

    expect(res.status).toBe(201);
    // The account Meta says owns the number, not the one sent.
    expect(res.body).toMatchObject({
      kind: 'whatsapp',
      has_credential: true,
      credentials_expire_at: null,
      config: {
        phone_number_id: numberOf(),
        waba_id: OWNER_WABA,
        credential_source: 'byot',
        display_phone_number: '+55 11 90000-0001',
        verified_name: 'Acme Suporte',
      },
    });
    expect(calls()).toEqual([
      `GET /${numberOf()}`,
      `POST /${OWNER_WABA}/subscribed_apps`,
    ]);
    expect(await storedCredentials(res.body.id)).toEqual({
      access_token: TOKEN,
    });
    expect(await db.Secret.count()).toBe(0);
    expect(await db.Tool.count({ where: { type: 'http' } })).toBe(0);
  });

  test('is never in a response, a stored column, an address or the log', async () => {
    const lines: string[] = [];
    const enabled = createDebug.disable();
    createDebug.enable('naturali-engine:*');
    const log = jest.spyOn(createDebug, 'log').mockImplementation((...args) => {
      lines.push(JSON.stringify(args));
    });
    try {
      const res = await create();
      flow.kinds.refuse('GET {id}');
      const refused = await flow.project.admin
        .patch(`${CHANNELS}/${res.body.id}`)
        .send({ credentials: { access_token: TOKEN } });
      const row = await rowOf(res.body.id);

      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).not.toContain(TOKEN);
      expect(JSON.stringify(res.body)).not.toContain(TOKEN);
      expect(JSON.stringify(row.toJSON())).not.toContain(TOKEN);
    } finally {
      flow.kinds.allow('GET {id}');
      log.mockRestore();
      createDebug.disable();
      createDebug.enable(enabled);
    }
    expect(lines.join('\n')).toContain('naturali-engine:');
    expect(lines.join('\n')).not.toContain(TOKEN);
    // An address is logged by whatever proxies it.
    for (const { query, token } of flow.apiRequests) {
      expect(token).toBe(TOKEN);
      expect(JSON.stringify(query)).not.toContain(TOKEN);
    }
  });

  test.each<[string, ApiAnswer, number, string, string | undefined]>([
    [
      'a token Meta rejects',
      { status: 401, body: { error: { code: 190 } } },
      400,
      'CHANNEL_CREDENTIALS_REJECTED',
      'credentials.access_token',
    ],
    [
      'a number the token cannot reach',
      { status: 400, body: { error: { code: 100 } } },
      400,
      'CHANNEL_CREDENTIALS_REJECTED',
      'config.phone_number_id',
    ],
    [
      'an answer about another number',
      { body: { id: '1' } },
      400,
      'CHANNEL_CREDENTIALS_REJECTED',
      'config.phone_number_id',
    ],
    [
      'Meta failing',
      { status: 500, body: Buffer.from('oops') },
      502,
      'CHANNEL_PROVIDER_UNAVAILABLE',
      undefined,
    ],
    [
      'an answer larger than any Meta gives',
      { body: Buffer.alloc(8 * 1024 * 1024 + 1) },
      502,
      'CHANNEL_PROVIDER_UNAVAILABLE',
      undefined,
    ],
    [
      'Meta asking to try again',
      { status: 400, body: { error: { code: 4, is_transient: true } } },
      502,
      'CHANNEL_PROVIDER_UNAVAILABLE',
      undefined,
    ],
  ])(
    'refuses %s and stores nothing',
    async (_, answer, status, code, field) => {
      refuseGet(answer);

      const res = await create();

      expect(res.status).toBe(status);
      expect(res.body.error.code).toBe(code);
      expect(res.body.error.meta?.field).toBe(field);
      await expectNothingStored();
    }
  );

  test('refuses a token that cannot subscribe to the business account', async () => {
    flow.kinds.refuse('POST subscribed_apps');
    try {
      const res = await create();

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'CHANNEL_CREDENTIALS_REJECTED',
        meta: { field: 'config.waba_id' },
      });
      await expectNothingStored();
    } finally {
      flow.kinds.allow('POST subscribed_apps');
    }
  });

  test('subscribes to the business account sent where Meta names none', async () => {
    refuseGet({ body: { id: numberOf() } });

    const res = await create({ config: { waba_id: SENT_WABA } });

    expect(res.body.config.waba_id).toBe(SENT_WABA);
    expect(calls()).toContain(`POST /${SENT_WABA}/subscribed_apps`);
  });

  test('connects a number whose business account nobody names', async () => {
    refuseGet({ body: { id: numberOf() } });

    const res = await create();

    expect(res.status).toBe(201);
    expect(res.body.config).toMatchObject({
      waba_id: null,
      verified_name: null,
    });
    expect(calls()).toEqual([`GET /${numberOf()}`]);
  });

  test('says a number is taken only to a token that controls it', async () => {
    await connected(create());

    const own = await create();
    refuseGet({ status: 400, body: {} });
    const stranger = await create();

    expect(own.status).toBe(409);
    expect(own.body.error.code).toBe('CHANNEL_ALREADY_CONNECTED');
    expect(stranger.status).toBe(400);
  });
});

describe('embedded signup', () => {
  test('exchanges the code, subscribes to the account and keeps the token alone', async () => {
    const res = await signup();

    expect(res.status).toBe(201);
    expect(res.body.config).toMatchObject({
      credential_source: 'embedded_signup',
      waba_id: SENT_WABA,
    });
    const [exchange, ...rest] = flow.apiRequests;
    expect(exchange).toMatchObject({
      path: '/oauth/access_token',
      token: null,
      query: {
        client_id: '900000000000009',
        client_secret: WHATSAPP_APP_SECRET,
        code: 'AQD-signup-code',
      },
    });
    expect(
      rest.map(({ path, token, verb }) => {
        return [verb, path, token];
      })
    ).toEqual([
      ['GET', `/${numberOf()}`, EXCHANGED_TOKEN],
      ['POST', `/${SENT_WABA}/subscribed_apps`, EXCHANGED_TOKEN],
    ]);
    expect(await storedCredentials(res.body.id)).toEqual({
      access_token: EXCHANGED_TOKEN,
    });
  });

  test('takes a token the deployment exchanged already', async () => {
    const res = await signup({ credentials: { access_token: TOKEN } });

    expect(res.status).toBe(201);
    expect(calls()).toEqual([
      `GET /${numberOf()}`,
      `POST /${SENT_WABA}/subscribed_apps`,
    ]);
    expect(res.body.config.credential_source).toBe('embedded_signup');
    expect(await storedCredentials(res.body.id)).toEqual({
      access_token: TOKEN,
    });
  });

  test.each([
    ['a generated PIN', {}, /^\d{6}$/],
    ['the PIN sent', { pin: '246810' }, /^246810$/],
  ])(
    'registers a number not on Cloud API with %s',
    async (_, pin, expected) => {
      refuseGet({ body: { id: numberOf(), platform_type: 'NOT_APPLICABLE' } });

      const res = await signup({
        credentials: { access_token: TOKEN, ...pin },
      });

      expect(res.status).toBe(201);
      const registered = flow.apiRequests.find(({ path }) => {
        return path === `/${numberOf()}/register`;
      });
      expect(registered?.body).toEqual({
        messaging_product: 'whatsapp',
        pin: expect.stringMatching(expected),
      });
      expect(await storedCredentials(res.body.id)).toEqual({
        access_token: TOKEN,
      });
    }
  );

  test('refuses the PIN Meta does not take', async () => {
    refuseGet({ body: { id: numberOf(), platform_type: 'NOT_APPLICABLE' } });
    flow.kinds.refuse('POST register');
    try {
      const res = await signup({ credentials: { access_token: TOKEN } });

      expect(res.status).toBe(400);
      expect(res.body.error.meta.field).toBe('credentials.pin');
    } finally {
      flow.kinds.allow('POST register');
    }
  });

  test.each<[string, ApiAnswer, number, string]>([
    [
      'a code Meta rejects',
      {
        status: 400,
        body: { error: { type: 'OAuthException', code: 100 } },
      },
      400,
      'CHANNEL_CREDENTIALS_REJECTED',
    ],
    [
      'an exchange Meta fails',
      { status: 400, body: { error: { type: 'OAuthException', code: 1 } } },
      502,
      'CHANNEL_PROVIDER_UNAVAILABLE',
    ],
    [
      'an exchange with no token',
      { body: {} },
      502,
      'CHANNEL_PROVIDER_UNAVAILABLE',
    ],
  ])('refuses %s', async (_, answer, status, code) => {
    refuseGet(answer);

    const res = await signup();

    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(code);
    await expectNothingStored();
  });

  test('does not spend the code on a number already connected', async () => {
    await connected(create());

    const res = await signup();

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CHANNEL_ALREADY_CONNECTED');
    expect(calls()).toEqual([]);
  });

  test('exchanges no code on a deployment without the app’s id', async () => {
    const id = process.env.WHATSAPP_APP_ID;
    delete process.env.WHATSAPP_APP_ID;
    try {
      const res = await signup();
      const exchanged = await signup({ credentials: { access_token: TOKEN } });

      expect(res.status).toBe(400);
      expect(res.body.error).toMatchObject({
        code: 'VALIDATION_FAILED',
        meta: { field: 'credentials.code' },
      });
      expect(exchanged.status).toBe(201);
    } finally {
      process.env.WHATSAPP_APP_ID = id;
    }
  });
});

describe('what a channel is sent', () => {
  const EMBEDDED = {
    phone_number_id: '1',
    waba_id: '2',
    credential_source: 'embedded_signup',
  };

  test.each<[string, Body, Body, string]>([
    ['no number', {}, { access_token: TOKEN }, 'config.phone_number_id'],
    [
      'a number that is an alias',
      { phone_number_id: 'me' },
      { access_token: TOKEN },
      'config.phone_number_id',
    ],
    [
      'another source',
      { phone_number_id: '1', credential_source: 'found' },
      { access_token: TOKEN },
      'config.credential_source',
    ],
    ['no token', { phone_number_id: '1' }, {}, 'credentials.access_token'],
    [
      'a code without signup',
      { phone_number_id: '1' },
      { code: 'AQD' },
      'credentials.code',
    ],
    ['signup with neither', EMBEDDED, {}, 'credentials.access_token'],
    [
      'signup with both',
      EMBEDDED,
      { code: 'AQD', access_token: TOKEN },
      'credentials.code',
    ],
    [
      'signup without an account',
      { ...EMBEDDED, waba_id: undefined },
      { code: 'AQD' },
      'config.waba_id',
    ],
    [
      'a PIN of another length',
      EMBEDDED,
      { code: 'AQD', pin: '12' },
      'credentials.pin',
    ],
    // `config` is stored and answered as it is.
    [
      'a token among the settings',
      { phone_number_id: '1', access_token: TOKEN },
      { access_token: TOKEN },
      'config.access_token',
    ],
    [
      'an unknown credential',
      { phone_number_id: '1' },
      { access_token: TOKEN, token: TOKEN },
      'credentials.token',
    ],
  ])('is refused for %s, before Meta is asked', async (...sent) => {
    const [, config, credentials, field] = sent;

    const res = await flow.project.admin.post(CHANNELS).send({
      project_id: flow.project.projectId,
      kind: 'whatsapp',
      config,
      credentials,
      default: { action: 'silence' },
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      meta: { field },
    });
    expect(JSON.stringify(res.body)).not.toContain(TOKEN);
    expect(calls()).toEqual([]);
  });
});

describe('PATCH /channels/{channel_id}', () => {
  const patch = (id: string, body: Body) => {
    return flow.project.admin.patch(`${CHANNELS}/${id}`).send(body);
  };

  test('replaces the token once it is shown to control the number', async () => {
    const next = secretSentinel({ label: 'wa-next' });
    const id = await connected(create());

    const res = await patch(id, { credentials: { access_token: next } });

    expect(res.status).toBe(200);
    expect(flow.apiRequests[0]).toMatchObject({
      path: `/${numberOf()}`,
      token: next,
    });
    expect(await storedCredentials(id)).toEqual({ access_token: next });
  });

  test('keeps the token in place of one Meta rejects', async () => {
    const id = await connected(create());
    refuseGet({ status: 401, body: { error: { code: 190 } } });

    const res = await patch(id, { credentials: { access_token: 'other' } });

    expect(res.status).toBe(400);
    expect(await storedCredentials(id)).toEqual({ access_token: TOKEN });
  });

  test('changes the settings sent, and takes back what a read answers', async () => {
    const id = await connected(signup());
    const read = await flow.project.admin.get(`${CHANNELS}/${id}`);

    const res = await patch(id, {
      config: { ...read.body.config, waba_id: OWNER_WABA },
    });

    expect(res.status).toBe(200);
    expect(res.body.config).toEqual({
      ...read.body.config,
      waba_id: OWNER_WABA,
    });
    expect(await storedCredentials(id)).toEqual({
      access_token: EXCHANGED_TOKEN,
    });
  });

  test('refuses another number', async () => {
    const id = await connected(create());

    const res = await patch(id, { config: { phone_number_id: numberOf(1) } });

    expect(res.status).toBe(400);
    expect(res.body.error.meta.field).toBe('config.phone_number_id');
    expect(calls()).toEqual([]);
  });

  test('asks Meta nothing to disable a channel', async () => {
    const id = await connected(create());

    const res = await patch(id, { active: false });

    expect(res.body.active).toBe(false);
    expect(calls()).toEqual([]);
  });
});

describe('DELETE /channels/{channel_id}', () => {
  const remove = async (id: string) => {
    const res = await flow.project.admin.delete(`${CHANNELS}/${id}`);
    expect(res.status).toBe(204);
    return flow.apiRequests.map(({ path, token, verb }) => {
      return [verb, path, token];
    });
  };

  test('unsubscribes the app with the last channel of a signed up account', async () => {
    const config = { waba_id: `3${numberOf()}` };
    const first = await connected(signup({ config }));
    const second = await connected(
      signup({ config: { ...config, phone_number_id: numberOf(1) } })
    );

    expect(await remove(first)).toEqual([]);
    expect(await remove(second)).toEqual([
      ['DELETE', `/3${numberOf()}/subscribed_apps`, EXCHANGED_TOKEN],
    ]);
  });

  test('leaves the subscription of a pasted token’s own app', async () => {
    const id = await connected(create());

    expect(await remove(id)).toEqual([]);
  });

  test('deletes the channel Meta does not release', async () => {
    const id = await connected(
      signup({ config: { waba_id: `4${numberOf()}` } })
    );
    flow.kinds.refuse('DELETE subscribed_apps');
    try {
      expect(await remove(id)).toHaveLength(1);
    } finally {
      flow.kinds.allow('DELETE subscribed_apps');
    }
    const read = await flow.project.admin.get(`${CHANNELS}/${id}`);
    expect(read.status).toBe(404);
  });
});

describe('a provider that does not answer', () => {
  test('is given up on in seconds, and frees the quota it was asked under', async () => {
    const quota = await flow.project.post('/api/v1/quotas', {
      project_id: flow.project.projectId,
      scope: 'project',
      metric: 'channels',
      window: 'current',
      limit: 1000,
    });
    const waits: number[] = [];
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    jest.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      waits.push(ms);
      return timeout(ms / 50);
    });
    flow.answerApiWith(({ verb }) => {
      return verb === 'GET' ? 'none' : undefined;
    });

    const slow = await create();

    jest.restoreAllMocks();
    flow.reset();
    expect(slow.status).toBe(502);
    expect(slow.body.error.code).toBe('CHANNEL_PROVIDER_UNAVAILABLE');
    // One wait for the whole connect, however many requests it takes.
    expect(waits).toEqual([10_000]);
    expect((await create()).status).toBe(201);
    await flow.project.admin.delete(`/api/v1/quotas/${quota}`);
  });
});

describe('a deployment without the app’s secret', () => {
  let secret: string | undefined;

  beforeEach(() => {
    secret = process.env.WHATSAPP_APP_SECRET;
  });

  afterEach(() => {
    process.env.WHATSAPP_APP_SECRET = secret;
  });

  test('connects no channel of the kind, lists none, and takes no delivery', async () => {
    const id = await connected(create());
    delete process.env.WHATSAPP_APP_SECRET;

    const refused = await create({ config: { phone_number_id: numberOf(1) } });
    const kinds = await flow.project.admin.get('/api/v1/channel-kinds');
    const read = await flow.project.admin.get(`${CHANNELS}/${id}`);
    const removed = await flow.project.admin.delete(`${CHANNELS}/${id}`);

    expect(refused.status).toBe(400);
    expect(refused.body.error.code).toBe('UNKNOWN_CHANNEL_KIND');
    expect(JSON.stringify(kinds.body)).not.toContain('"whatsapp"');
    // One connected before stays readable, and can be deleted.
    expect(read.status).toBe(200);
    expect(removed.status).toBe(204);
  });
});
