import crypto from 'node:crypto';

import type {
  ChannelDefinition,
  ChannelTransport,
  ConnectedChannel,
  WebhookRequest,
} from 'src/lib/channelDefinition';
import { listChannelDefinitions } from 'src/lib/channelRegistry';

import { slackChannel } from '../../fixtures/channels/slackChannel';
import { telegramChannel } from '../../fixtures/channels/telegramChannel';

// The contract every kind implements, exercised by two kinds written from
// their providers' documentation: no route receives a provider's request.

const SIGNING_SECRET = 'signing-secret';

const answer = async () => {
  return { ok: true, result: { message_thread_id: 77 } };
};

const slack = slackChannel({ call: answer, signingSecret: SIGNING_SECRET });
const telegram = telegramChannel({
  call: answer,
  webhookKey: 'webhook-key',
  webhookUrl: 'https://example.com/hooks',
});

const receive = (args: {
  definition: ChannelDefinition;
  request: Pick<WebhookRequest, 'headers' | 'body'>;
}) => {
  const transport: ChannelTransport = args.definition.transports[0];
  if (transport.type !== 'webhook') throw new Error('not a webhook');
  return transport.receive({
    request: { method: 'POST', query: {}, ...args.request },
    channel: null,
  });
};

const CHANNEL: ConnectedChannel = { id: 'chan_1', config: {}, credentials: {} };

const parse = async (args: { definition: ChannelDefinition; raw: object }) => {
  return args.definition.parse({ channel: CHANNEL, raw: args.raw });
};

const slackRequest = (args: { payload: object; secret?: string }) => {
  const body = Buffer.from(JSON.stringify(args.payload));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto
    .createHmac('sha256', args.secret ?? SIGNING_SECRET)
    .update(`v0:${timestamp}:${body.toString()}`)
    .digest('hex');
  return {
    body,
    headers: {
      'x-slack-request-timestamp': timestamp,
      'x-slack-signature': `v0=${signature}`,
    },
  };
};

const slackEvent = (event: object) => {
  return {
    type: 'event_callback',
    token: 'verification',
    team_id: 'T0AB',
    api_app_id: 'A0AB',
    event_id: 'Ev0AB',
    event_time: 1_700_000_000,
    event,
  };
};

const surfaceOf = (args: { definition: ChannelDefinition; name: string }) => {
  const surface = args.definition.surfaces.find(({ name }) => {
    return name === args.name;
  });
  if (!surface) throw new Error(args.name);
  return surface;
};

test('this deployment connects neither', () => {
  const connected = listChannelDefinitions().map(({ kind }) => {
    return kind;
  });
  expect(connected).not.toContain('slack');
  expect(connected).not.toContain('telegram');
});

describe('slack', () => {
  const mention = slackEvent({
    type: 'app_mention',
    user: 'U0AB',
    text: '<@UBOT> hi',
    ts: '1700000000.000100',
    channel: 'C0AB',
    event_ts: '1700000000.000100',
  });

  test('answers the URL check, names a signed event and refuses another', () => {
    const challenge = slackRequest({
      payload: { type: 'url_verification', challenge: 'abc' },
    });

    expect(receive({ definition: slack, request: challenge })).toEqual({
      type: 'reply',
      status: 200,
      body: 'abc',
    });
    expect(
      receive({
        definition: slack,
        request: slackRequest({ payload: mention }),
      })
    ).toMatchObject({
      type: 'events',
      events: [{ routingKey: 'T0AB', dedupeKey: 'Ev0AB', orderKey: 'C0AB' }],
    });
    expect(
      receive({
        definition: slack,
        request: slackRequest({ payload: mention, secret: 'other' }),
      })
    ).toEqual({ type: 'rejected', status: 401 });
  });

  test('a mention opens a thread its answer goes to', async () => {
    const message = await parse({ definition: slack, raw: mention });
    if (message?.type !== 'message') throw new Error('not a message');
    const { conversation, prepare } = surfaceOf({
      definition: slack,
      name: message.surface,
    });
    if (conversation.by !== 'thread') throw new Error('not threaded');
    const target = await conversation.start({
      channel: CHANNEL,
      message,
      title: 'hi',
    });

    expect(message).toMatchObject({
      surface: 'channel',
      place: 'T0AB:C0AB',
      thread: null,
      author: { id: 'T0AB:U0AB' },
    });
    expect(
      prepare({
        channel: CHANNEL,
        target,
        text: 'Hello',
        part: 0,
        answers: null,
      })
    ).toEqual([
      { channel: 'C0AB', thread_ts: '1700000000.000100', text: 'Hello' },
    ]);
  });

  test('a direct message is the person’s own place', async () => {
    expect(
      await parse({
        definition: slack,
        raw: slackEvent({
          type: 'message',
          channel_type: 'im',
          user: 'U0AB',
          text: 'hi',
          ts: '1700000001.000100',
          thread_ts: '1700000000.000100',
          channel: 'D0AB',
        }),
      })
    ).toMatchObject({
      surface: 'dm',
      place: 'T0AB:U0AB',
      thread: '1700000000.000100',
    });
  });

  test('drops its own messages and a channel’s that name nobody', async () => {
    const base = { user: 'U0AB', ts: '1.2', channel: 'C0AB', text: 'hi' };

    expect(
      await parse({
        definition: slack,
        raw: slackEvent({ ...base, type: 'app_mention', bot_id: 'B1' }),
      })
    ).toBeNull();
    expect(
      await parse({
        definition: slack,
        raw: slackEvent({ ...base, type: 'message', channel_type: 'channel' }),
      })
    ).toBeNull();
  });
});

describe('telegram', () => {
  const message = (fields: object) => {
    return {
      update_id: 5,
      message: {
        message_id: 9,
        from: { id: 42, is_bot: false, first_name: 'Ana' },
        date: 1_700_000_000,
        ...fields,
      },
    };
  };
  const group = { id: -100, type: 'supergroup', title: 'Team' };

  test('accepts only the secret its webhook was registered with', async () => {
    const registered: object[] = [];
    const definition = telegramChannel({
      webhookKey: 'webhook-key',
      webhookUrl: 'https://example.com/hooks',
      call: async ({ payload }) => {
        registered.push(payload);
        return {};
      },
    });
    await definition.connection.provision?.({
      channel: {
        id: 'chan_1',
        config: {},
        credentials: { bot_token: '123:secret' },
      },
      saveConfig: async () => {},
    });
    const [{ secret_token: secret }] = registered as { secret_token: string }[];
    const body = Buffer.from(
      JSON.stringify(message({ chat: group, text: 'hi' }))
    );
    const request = (value: string) => {
      return { body, headers: { 'x-telegram-bot-api-secret-token': value } };
    };

    expect(receive({ definition, request: request(secret) })).toMatchObject({
      type: 'events',
      events: [{ routingKey: '123', dedupeKey: '5', orderKey: '-100' }],
    });
    expect(
      receive({ definition, request: request(secret.replace('123', '124')) })
    ).toEqual({ type: 'rejected', status: 401 });
  });

  test('a group’s topic answers in its thread, a group in none', async () => {
    const topic = await parse({
      definition: telegram,
      raw: message({
        chat: group,
        text: 'hi',
        is_topic_message: true,
        message_thread_id: 12,
      }),
    });
    const plain = await parse({
      definition: telegram,
      raw: message({ chat: group, text: 'hi' }),
    });

    expect(topic).toMatchObject({
      surface: 'topic',
      place: '-100',
      thread: '12',
    });
    expect(plain).toMatchObject({
      surface: 'group',
      place: '-100',
      thread: '',
    });
    const { prepare } = surfaceOf({ definition: telegram, name: 'topic' });
    expect(
      prepare({
        channel: CHANNEL,
        target: { place: '-100', thread: '12' },
        text: 'a',
        part: 0,
        answers: null,
      })
    ).toEqual([
      { chat_id: '-100', message_thread_id: 12, text: 'a', parse_mode: 'HTML' },
    ]);
    expect(
      prepare({
        channel: CHANNEL,
        target: { place: '-100', thread: '' },
        text: 'a',
        part: 0,
        answers: null,
      })
    ).toEqual([{ chat_id: '-100', text: 'a', parse_mode: 'HTML' }]);
  });

  test('a photo keeps its largest size and its caption', async () => {
    expect(
      await parse({
        definition: telegram,
        raw: message({
          chat: { id: 42, type: 'private' },
          caption: 'look',
          photo: [{ file_id: 'small' }, { file_id: 'large' }],
        }),
      })
    ).toMatchObject({
      surface: 'dm',
      text: 'look',
      media: [{ id: 'large', contentType: 'image/jpeg' }],
    });
  });

  test('a group that becomes a supergroup moves its address', async () => {
    expect(
      await parse({
        definition: telegram,
        raw: message({
          chat: { id: -7, type: 'group' },
          migrate_to_chat_id: -1007,
        }),
      })
    ).toEqual({
      type: 'place_moved',
      surface: 'group',
      from: '-7',
      to: '-1007',
    });
  });
});
