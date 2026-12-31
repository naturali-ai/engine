import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Op } from '@ttoss/postgresdb';
import { db } from 'src/db';
import { undeliveredQueue } from 'src/lib/channelQueueNames';
import { drainQueue } from 'src/lib/queue';

import {
  sendHook,
  sessionOf,
  settledOutcomes,
} from '../../fixtures/channels/channelFlow';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import {
  metaEscaped,
  metaHeaders,
  WHATSAPP_VERIFY_TOKEN,
} from '../../fixtures/channels/graphApi';
import {
  KIND_DRIVERS,
  type KindDriver,
  phoneNumberIdOf,
  whatsappDelivery,
} from '../../fixtures/channels/kindDrivers';
import type { ApiAnswer } from '../../fixtures/channels/providerPayload';
import { holdsThroughout, pollUntil } from '../../fixtures/poll';
import { secretSentinel } from '../../fixtures/secretSentinel';
import { testClient } from '../../testClient';

// What Meta sends the platform app's one webhook, and what the contact reads.

const HOOK = '/hooks/channels/whatsapp';
const CHALLENGE = secretSentinel({ label: 'challenge' });
const CONTACT = '5511999998888';
const UNREADABLE =
  'I can’t listen to audio or open images and files yet. Could you send it as text?';

const driver = KIND_DRIVERS.find(({ kind }) => {
  return kind === 'whatsapp';
}) as KindDriver;

let flow: Awaited<ReturnType<typeof startChannelFlow>>;
let sequence = 0;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'wamessages' });
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
});

const deliver = (args: {
  payload: unknown;
  headers?: (body: string) => Record<string, string>;
}) => {
  const body = JSON.stringify(args.payload);
  const headers = (args.headers ?? metaHeaders)(body);
  return sendHook({ path: HOOK, headers, body });
};

/** One message of the contact to a channel's number, with Meta's own fields. */
const deliveryOf = (args: {
  account: number;
  message: Record<string, unknown>;
  from?: string;
}) => {
  sequence += 1;
  return whatsappDelivery({
    phoneNumberId: phoneNumberIdOf(args.account),
    from: args.from ?? CONTACT,
    message: { id: `wamid.own${sequence}`, ...args.message },
  });
};

/** Meta's report on a message the channel sent. */
const statusDelivery = (args: {
  account: number;
  id: string;
  status: string;
  errors?: object[];
}) => {
  const { account, errors, id, status } = args;
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: { phone_number_id: phoneNumberIdOf(account) },
              statuses: [
                {
                  id,
                  status,
                  recipient_id: CONTACT,
                  ...(errors && { errors }),
                },
              ],
            },
          },
        ],
      },
    ],
  };
};

const text = (body: string) => {
  return { type: 'text', text: { body } };
};

const posts = () => {
  return flow.posts(driver);
};

const inboundCount = () => {
  return db.ChannelInbound.count();
};

describe('GET /hooks/channels/whatsapp', () => {
  const challenge = (query: Record<string, string>) => {
    return testClient.get(HOOK).query({
      'hub.mode': 'subscribe',
      'hub.verify_token': WHATSAPP_VERIFY_TOKEN,
      'hub.challenge': CHALLENGE,
      ...query,
    });
  };

  test('echoes the challenge to the deployment’s verify token', async () => {
    const res = await challenge({});

    expect(res.status).toBe(200);
    expect(res.text).toBe(CHALLENGE);
  });

  test.each([
    ['another token', { 'hub.verify_token': 'wrong' }],
    ['another mode', { 'hub.mode': 'unsubscribe' }],
  ])('refuses %s', async (_, query) => {
    const res = await challenge(query);

    expect(res.status).toBe(403);
    expect(res.text).not.toContain(CHALLENGE);
  });

  test('refuses every token where the deployment sets none', async () => {
    delete process.env.WHATSAPP_VERIFY_TOKEN;
    try {
      expect((await challenge({})).status).toBe(403);
      expect((await challenge({ 'hub.verify_token': '' })).status).toBe(403);
    } finally {
      process.env.WHATSAPP_VERIFY_TOKEN = WHATSAPP_VERIFY_TOKEN;
    }
  });
});

describe('the signature of a delivery', () => {
  test('covers the escaped form of accents and emoji', async () => {
    const { account, channelId } = await flow.connect({ driver });
    const payload = deliveryOf({ account, message: text('Olá 👋') });
    expect(metaEscaped(JSON.stringify(payload))).toContain('\\ud83d\\udc4b');

    expect((await deliver({ payload })).status).toBe(200);

    await settledOutcomes({ channelId, events: 1 });
    expect(posts()).toEqual([{ person: CONTACT, text: 'You said: Olá 👋' }]);
  });

  test.each<[string, (body: string) => Record<string, string>]>([
    [
      'none',
      () => {
        return {};
      },
    ],
    [
      'another secret’s',
      (body) => {
        return metaHeaders(body, 'other-secret');
      },
    ],
    [
      'another body’s',
      (body) => {
        return metaHeaders(body.replace('Olá', 'Oló'));
      },
    ],
  ])('refuses %s, and stores nothing', async (_, headers) => {
    const { account } = await flow.connect({ driver });
    const before = await inboundCount();

    const res = await deliver({
      payload: deliveryOf({ account, message: text('Olá') }),
      headers,
    });

    expect(res.status).toBe(401);
    expect(await inboundCount()).toBe(before);
  });

  test('refuses a signed body that is no JSON', async () => {
    const res = await sendHook({
      path: HOOK,
      headers: metaHeaders('not json'),
      body: 'not json',
    });

    expect(res.status).toBe(400);
  });

  test('is checked against the app’s secret alone: without one, nothing is taken', async () => {
    const { account } = await flow.connect({ driver });
    const secret = process.env.WHATSAPP_APP_SECRET;
    const payload = deliveryOf({ account, message: text('Hi') });
    const before = await inboundCount();
    delete process.env.WHATSAPP_APP_SECRET;
    try {
      const unset = await deliver({
        payload,
        headers: (body) => {
          return metaHeaders(body, '');
        },
      });
      expect(unset.status).toBe(404);
    } finally {
      process.env.WHATSAPP_APP_SECRET = secret;
    }
    expect(await inboundCount()).toBe(before);
  });
});

describe('a delivery', () => {
  test('carries messages of several channels, each answered by its own', async () => {
    const first = await flow.connect({ driver });
    const second = await flow.connect({ driver });
    const [one, two, three] = [
      deliveryOf({ account: first.account, message: text('to one') }),
      deliveryOf({ account: second.account, message: text('to two') }),
      deliveryOf({
        account: second.account,
        message: text('to two too'),
        from: '5511777776666',
      }),
    ].map(({ entry }) => {
      return entry[0];
    });
    const payload = {
      object: 'whatsapp_business_account',
      entry: [one, { ...two, changes: [...two.changes, ...three.changes] }],
    };

    expect((await deliver({ payload })).status).toBe(200);

    await settledOutcomes({ channelId: first.channelId, events: 1 });
    await settledOutcomes({ channelId: second.channelId, events: 2 });
    expect(
      flow.apiRequests
        .filter(({ path }) => {
          return path.endsWith('/messages');
        })
        .map(({ body, path }) => {
          return [path, driver.readPost(body).text];
        })
        .sort()
    ).toEqual([
      [`/${phoneNumberIdOf(first.account)}/messages`, 'You said: to one'],
      [`/${phoneNumberIdOf(second.account)}/messages`, 'You said: to two'],
      [`/${phoneNumberIdOf(second.account)}/messages`, 'You said: to two too'],
    ]);
  });

  test('is taken and dropped for a number no channel has', async () => {
    const before = await inboundCount();

    const res = await deliver({
      payload: deliveryOf({ account: 1, message: text('Hi') }),
    });

    expect(res.status).toBe(200);
    expect(await inboundCount()).toBe(before);
  });

  test('stores nothing for a delivered or read status, or a message with no sender', async () => {
    const { account } = await flow.connect({ driver });
    const before = await inboundCount();

    for (const status of ['sent', 'delivered', 'read']) {
      const callback = statusDelivery({ account, id: 'wamid.sent', status });
      expect((await deliver({ payload: callback })).status).toBe(200);
    }
    expect((await deliver({ payload: {} })).status).toBe(200);
    const senderless = deliveryOf({ account, message: text('Hi'), from: '' });
    expect((await deliver({ payload: senderless })).status).toBe(200);

    expect(await inboundCount()).toBe(before);
  });
});

describe('an answer Meta takes and then fails', () => {
  const UNDELIVERABLE = {
    code: 131026,
    title: 'Message undeliverable',
    message: 'Message undeliverable',
    error_data: { details: `Message to ${CONTACT} undeliverable.` },
  };

  /** Answers the contact once, under a message id of its own. */
  const answered = async (args: { account: number; channelId: string }) => {
    sequence += 1;
    const sentId = `wamid.answer${sequence}`;
    flow.answerApiWith(({ path }): ApiAnswer | undefined => {
      if (!path.endsWith('/messages')) return undefined;
      return {
        body: { messaging_product: 'whatsapp', messages: [{ id: sentId }] },
      };
    });
    const { account, channelId } = args;
    await deliver({ payload: deliveryOf({ account, message: text('Hi') }) });
    await settledOutcomes({ channelId, events: 1 });
    const channel = await db.Channel.findOne({
      where: { publicId: channelId },
    });
    const sent = await pollUntil({
      read: () => {
        return db.ChannelDelivery.findOne({
          where: { channelId: channel?.id as number },
        });
      },
      done: (row) => {
        return row?.status === 'sent';
      },
    });
    return { sentId, delivery: sent as NonNullable<typeof sent> };
  };

  const failures = () => {
    return flow.eventsOf('channels.delivery_failed');
  };

  test('is failed and announced once, with Meta’s code and words', async () => {
    const { account, channelId } = await flow.connect({ driver });
    const { delivery, sentId } = await answered({ account, channelId });
    const failed = statusDelivery({
      account,
      id: sentId,
      status: 'failed',
      errors: [UNDELIVERABLE],
    });

    expect((await deliver({ payload: failed })).status).toBe(200);
    expect((await deliver({ payload: failed })).status).toBe(200);

    const { data } = await flow.eventOf('channels.delivery_failed');
    const error = {
      code: 'CHANNEL_POST_REJECTED',
      meta: {
        provider_status: null,
        provider_code: '131026',
        provider_message: 'Message to [number] undeliverable.',
      },
    };
    expect(data).toMatchObject({ id: channelId, attempts: null, error });
    await delivery.reload();
    expect(delivery).toMatchObject({ status: 'failed', error });
    await holdsThroughout({
      read: failures,
      check: (heard) => {
        expect(heard).toHaveLength(1);
      },
    });
  });

  test('is failed and announced once when it arrives before its message id is recorded', async () => {
    const { account, channelId } = await flow.connect({ driver });
    const { delivery, sentId } = await answered({ account, channelId });
    // As between Meta's acceptance of the post and the record of its id.
    await delivery.update({ status: 'pending', providerMessageIds: [] });

    const failed = statusDelivery({
      account,
      id: sentId,
      status: 'failed',
      errors: [UNDELIVERABLE],
    });
    expect((await deliver({ payload: failed })).status).toBe(200);
    await delivery.update({ providerMessageIds: [sentId] });
    await delivery.update({ status: 'sent' });

    await flow.eventOf('channels.delivery_failed');
    await delivery.reload();
    expect(delivery.status).toBe('failed');
    await holdsThroughout({
      read: failures,
      check: (heard) => {
        expect(heard).toHaveLength(1);
      },
    });
  });

  test('ends as a failed report, the answer untouched, when its message id is never recorded', async () => {
    const { account, channelId } = await flow.connect({ driver });
    const { delivery, sentId } = await answered({ account, channelId });
    await delivery.update({ status: 'pending', providerMessageIds: [] });

    const failed = statusDelivery({
      account,
      id: sentId,
      status: 'failed',
      errors: [UNDELIVERABLE],
    });
    expect((await deliver({ payload: failed })).status).toBe(200);
    const report = () => {
      return db.QueueItem.findOne({
        where: {
          queue: undeliveredQueue.name,
          dedupeKey: { [Op.like]: `%:${sentId}` },
        },
      });
    };
    const first = await pollUntil({
      read: report,
      done: (item) => {
        return (item?.failures ?? 0) > 0;
      },
    });
    // As after every attempt but the last.
    await first?.update({
      failures: undeliveredQueue.attempts - 1,
      availableAt: new Date(0),
    });
    await drainQueue({ queue: undeliveredQueue });

    const ended = await pollUntil({
      read: report,
      done: (item) => {
        return item?.failedAt != null;
      },
    });
    expect(ended?.error).toBeTruthy();
    await delivery.reload();
    expect(delivery.status).toBe('pending');
    expect(await failures()).toEqual([]);
    // The tests after it wait for no answer to be posting.
    await delivery.update({ status: 'sent', providerMessageIds: [sentId] });
  });

  test('changes nothing where the status names no message of the channel', async () => {
    const { account, channelId } = await flow.connect({ driver });
    const other = await flow.connect({ driver });
    const { delivery, sentId } = await answered({ account, channelId });

    for (const payload of [
      statusDelivery({
        account: other.account,
        id: sentId,
        status: 'failed',
        errors: [UNDELIVERABLE],
      }),
      statusDelivery({
        account,
        id: 'wamid.unknown',
        status: 'failed',
        errors: [UNDELIVERABLE],
      }),
    ]) {
      expect((await deliver({ payload })).status).toBe(200);
    }

    await holdsThroughout({
      read: failures,
      check: (heard) => {
        expect(heard).toEqual([]);
      },
    });
    await delivery.reload();
    expect(delivery.status).toBe('sent');
  });
});

describe('a message', () => {
  test('is answered on the number it was sent to, with the channel’s token', async () => {
    const { account, channelId, write } = await flow.connect({ driver });

    await write({ text: 'oi' });

    await settledOutcomes({ channelId, events: 1 });
    expect(flow.apiRequests.at(-1)).toEqual({
      verb: 'POST',
      path: `/${phoneNumberIdOf(account)}/messages`,
      query: {},
      token: driver.credentials(account).access_token,
      body: {
        messaging_product: 'whatsapp',
        to: '42',
        type: 'text',
        text: { body: 'You said: oi' },
      },
    });
    const session = await sessionOf({ channelId });
    const address = await db.Address.findOne({
      where: { publicId: session.systemTags.address },
    });
    expect(address).toMatchObject({
      identifier: 'whatsapp:dm:42',
      displayName: 'Ana',
    });
    // What was posted is dropped, and never held the token.
    const stored = await db.ChannelDelivery.findAll();
    expect(JSON.stringify(stored)).not.toContain('*secret*');
  });

  test.each([
    ['button', { button: { text: 'Falar com vendas' } }],
    ['interactive', { interactive: { button_reply: { title: 'Sim' } } }],
    ['interactive', { interactive: { list_reply: { title: 'Plano B' } } }],
  ])('of a tapped %s reads as its title: %j', async (type, fields) => {
    const { account, channelId } = await flow.connect({ driver });

    await deliver({
      payload: deliveryOf({ account, message: { type, ...fields } }),
    });

    await settledOutcomes({ channelId, events: 1 });
    const [title] = JSON.stringify(fields).match(/[^":{}]+(?="}+$)/) ?? [];
    expect(posts()).toEqual([{ person: CONTACT, text: `You said: ${title}` }]);
  });

  test('that is a reaction gets no answer', async () => {
    const { account, channelId } = await flow.connect({ driver });

    await deliver({
      payload: deliveryOf({
        account,
        message: { type: 'reaction', reaction: { emoji: '👍' } },
      }),
    });

    expect(await settledOutcomes({ channelId, events: 1 })).toMatchObject([
      { status: 'unanswered', reason: 'no_message' },
    ]);
    expect(posts()).toEqual([]);
  });
});

describe('media', () => {
  const VOICE = {
    type: 'audio',
    audio: { id: '7001', mime_type: 'audio/ogg; codecs=opus' },
  };
  const BYTES = Buffer.from('OggS-voice-bytes');

  let converter: { url: string; close: () => Promise<unknown> };
  let transcript: string | null = 'quero agendar';

  beforeAll(async () => {
    const server = createServer((_, res) => {
      res.writeHead(transcript === null ? 500 : 200, {
        'Content-Type': 'application/json',
      });
      res.end(
        JSON.stringify({ pages: [{ text: transcript, page_number: 1 }] })
      );
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    converter = {
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      close: () => {
        return new Promise((resolve) => {
          server.close(resolve);
        });
      },
    };
    const { project } = flow;
    const toolId = await project.post('/api/v1/tools', {
      project_id: project.projectId,
      name: 'wa-converter',
      type: 'http',
      execute: { url: converter.url, method: 'POST' },
    });
    await project.post('/api/v1/ingestion-rules', {
      project_id: project.projectId,
      content_type_glob: 'audio/*',
      tool_id: toolId,
      policy_ids: [
        await project.post('/api/v1/policies', {
          name: 'wa-converter',
          document: {
            statement: [{ effect: 'Allow', action: ['tools:CallTool'] }],
          },
        }),
      ],
    });
  });

  afterAll(async () => {
    await converter.close();
  });

  beforeEach(() => {
    transcript = 'quero agendar';
  });

  /** Meta's two steps: the media's address, then its bytes. */
  const serveMedia = (args: {
    size?: number;
    bytes?: Buffer;
    url?: string;
  }) => {
    flow.answerApiWith(({ path, verb }): ApiAnswer | undefined => {
      if (path === '/download') return { body: args.bytes ?? BYTES };
      if (!path.startsWith('/70') || verb !== 'GET') return undefined;
      return {
        body: {
          url: args.url ?? `${process.env.WHATSAPP_GRAPH_URL}/download`,
          mime_type: 'audio/ogg',
          file_size: args.size ?? BYTES.length,
        },
      };
    });
  };

  const paths = () => {
    return flow.apiRequests
      .filter(({ verb }) => {
        return verb === 'GET';
      })
      .map(({ path }) => {
        return path;
      });
  };

  const sendMedia = async (args: {
    message: Record<string, unknown>;
    default?: Record<string, unknown>;
  }) => {
    const { account, channelId } = await flow.connect({
      driver,
      default: args.default,
    });
    flow.apiRequests.length = 0;
    await deliver({ payload: deliveryOf({ account, message: args.message }) });
    return settledOutcomes({ channelId, events: 1 });
  };

  test('a voice note reaches the agent as its transcript', async () => {
    serveMedia({});

    const [outcome] = await sendMedia({ message: VOICE });

    expect(outcome.status).toBe('answered');
    expect(posts()).toEqual([
      {
        person: CONTACT,
        text: 'You said: [Voice message, transcribed]\nquero agendar',
      },
    ]);
    expect(paths()).toEqual(['/7001', '/download']);
    for (const { token } of flow.apiRequests) expect(token).toMatch(/^EAAG/);
  });

  test('a file carries its caption after what was read', async () => {
    serveMedia({});

    await sendMedia({
      message: {
        type: 'document',
        document: {
          id: '7002',
          mime_type: 'audio/mpeg',
          filename: 'recado.mp3',
          caption: 'ouve isso',
        },
      },
    });

    expect(posts()[0].text).toContain('quero agendar\n\nCaption: ouve isso');
  });

  test.each<[string, Parameters<typeof serveMedia>[0], string[]]>([
    [
      'said to be over the limit, never downloaded',
      { size: 26 * 1024 * 1024 },
      ['/7001'],
    ],
    [
      'over the limit whatever was said',
      { bytes: Buffer.alloc(25 * 1024 * 1024 + 1) },
      ['/7001', '/download'],
    ],
    [
      'at an address less protected than the API’s',
      { url: 'ftp://127.0.0.1/download' },
      ['/7001'],
    ],
    ['with no address', { url: '' }, ['/7001']],
  ])('answers the unreadable line to media %s', async (_, served, asked) => {
    serveMedia(served);

    const [outcome] = await sendMedia({ message: VOICE });

    expect(outcome.reason).toBe('unreadable_media');
    expect(posts()).toEqual([{ person: CONTACT, text: UNREADABLE }]);
    expect(paths()).toEqual(asked);
  });

  test('answers the unreadable line, in the channel’s language, to what cannot be read', async () => {
    serveMedia({});
    transcript = null;

    await sendMedia({ message: VOICE, default: { language: 'pt-BR' } });

    expect(posts()[0].text).toContain('Ainda não consigo ouvir áudios');
    expect(flow.modelRequests).toEqual([]);
  });

  test.each([
    ['video', { video: { id: '7003', mime_type: 'video/mp4' } }],
    ['sticker', { sticker: { id: '7004', mime_type: 'image/webp' } }],
    ['location', { location: { latitude: 1, longitude: 2 } }],
    ['contacts', { contacts: [{ name: { first_name: 'Ana' } }] }],
    ['audio', {}],
  ])(
    'asks for text in place of a %s, and downloads none',
    async (type, fields) => {
      await sendMedia({ message: { type, ...fields } });

      expect(posts()).toEqual([{ person: CONTACT, text: UNREADABLE }]);
      expect(paths()).toEqual([]);
    }
  );

  test('is neither read nor answered on a silent channel', async () => {
    const [outcome] = await sendMedia({
      message: VOICE,
      default: { action: 'silence', agent_id: null },
    });

    expect(outcome.reason).toBe('silence');
    expect(flow.apiRequests).toEqual([]);
  });
});

describe('an answer Meta refuses', () => {
  const refuse = (error: Record<string, unknown>, times: number) => {
    let refused = 0;
    flow.answerApiWith(({ path }): ApiAnswer | undefined => {
      if (!path.endsWith('/messages') || refused === times) return undefined;
      refused += 1;
      return { status: 400, body: { error } };
    });
  };

  test('for good is announced with Meta’s code and words, never the contact', async () => {
    const { account, channelId } = await flow.connect({ driver });
    refuse(
      {
        code: 130497,
        message: '(#130497) Restricted',
        error_data: {
          details: `Restricted from messaging ${CONTACT} in this country.`,
        },
      },
      Infinity
    );

    await deliver({ payload: deliveryOf({ account, message: text('Hi') }) });
    await settledOutcomes({ channelId, events: 1 });

    const { data } = await flow.eventOf('channels.delivery_failed');
    expect(data).toMatchObject({
      attempts: 1,
      error: {
        code: 'CHANNEL_POST_REJECTED',
        meta: {
          provider_status: 400,
          provider_code: '130497',
          provider_message:
            'Restricted from messaging [number] in this country.',
        },
      },
    });
    expect(posts()).toHaveLength(1);
  });

  test.each([
    ['a rate limit', { code: 131056 }],
    ['what it marks transient', { code: 1, is_transient: true }],
  ])('for %s is resent, though its status is 400', async (_, error) => {
    const { account, channelId } = await flow.connect({ driver });
    const failures = () => {
      return db.ChannelDelivery.count({ where: { status: 'failed' } });
    };
    const before = await failures();
    refuse(error, 1);

    await deliver({ payload: deliveryOf({ account, message: text('Hi') }) });
    await settledOutcomes({ channelId, events: 1 });

    expect(posts()).toHaveLength(2);
    expect(await failures()).toBe(before);
  });
});
