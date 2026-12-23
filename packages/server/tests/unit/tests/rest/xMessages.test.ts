import { bytesToBase64, createChat } from '@xdevplatform/chat-xdk-server';
import { db } from 'src/db';
import { postRefused } from 'src/lib/channelPost';

import {
  outcomesOf,
  sendHook,
  sessionOf,
  settledInHaste,
  settledOutcomes,
} from '../../fixtures/channels/channelFlow';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import { unencryptedMessageEvent } from '../../fixtures/channels/xChatEvents';
import { xDelivery, xDriver } from '../../fixtures/channels/xDriver';
import { xKeyOf } from '../../fixtures/channels/xPeople';
import { fakeX, xApi, xCredentials } from '../../fixtures/channels/xProvider';

// What the x kind reads and writes in a conversation, beyond what every kind
// does (`channelFlow.test.ts`).

const PERSON = '42';

let flow: Awaited<ReturnType<typeof startChannelFlow>>;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'chxmsg' });
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
});

const requestsTo = (method: string) => {
  return flow.kinds.requests.filter((request) => {
    return request.method === method;
  });
};

const FIXED = { action: 'message', agent_id: undefined, text: 'Got it' };
const ACCEPT = 'POST /2/chat/message_requests/{id}/accept';

/** A bot answering with a fixed text, and a delivery of the person's to it. */
const connectFixed = async (action: Record<string, unknown> = FIXED) => {
  const connected = await flow.connect({ driver: xDriver, default: action });
  const botId = String(connected.account);
  const person = await fakeX.personOf({ botId, person: PERSON });
  const deliver = (payload: Record<string, unknown>) => {
    return sendHook(
      xDelivery({
        botId,
        channelId: connected.channelId,
        payload: {
          conversation_id: person.conversationId,
          sender_id: PERSON,
          ...payload,
        },
      })
    );
  };
  return { ...connected, botId, person, deliver };
};

test('accepts the message request before it answers', async () => {
  const { channelId, write } = await flow.connect({ driver: xDriver });
  await write({ text: 'hi' });
  await settledOutcomes({ channelId, events: 1 });

  const methods = flow.kinds.requests.map(({ method }) => {
    return method;
  });
  const accepted = methods.indexOf(ACCEPT);
  expect(accepted).toBeGreaterThan(-1);
  expect(accepted).toBeLessThan(methods.indexOf(xDriver.postMethod));
  expect(flow.posts(xDriver)).toEqual([
    { person: PERSON, text: 'You said: hi' },
  ]);
});

test('reads a message whose key change came in an earlier delivery', async () => {
  const { channelId, deliver, person } = await connectFixed();
  await deliver({ encoded_event: person.encrypt('hello') });
  await settledOutcomes({ channelId, events: 1 });

  expect(flow.posts(xDriver)).toEqual([{ person: PERSON, text: 'Got it' }]);
});

test('answers nothing it cannot verify, nor one named by another conversation', async () => {
  const { botId, channelId, deliver, person } = await connectFixed();
  const plain = unencryptedMessageEvent({
    messageId: 'plain-1',
    senderId: PERSON,
    conversationId: person.conversationId,
    text: 'hello',
  });
  await deliver({
    encoded_event: plain,
    conversation_key_change_event: person.keyChange,
  });
  await deliver({ encoded_event: 'AAAA' });
  await deliver({
    sender_id: '43',
    conversation_id: `43:${botId}`,
    encoded_event: person.encrypt('as another'),
    conversation_key_change_event: person.keyChange,
  });
  const outcomes = await settledOutcomes({ channelId, events: 3 });

  expect(
    outcomes.map(({ reason, status }) => {
      return [status, reason];
    })
  ).toEqual(Array(3).fill(['unanswered', 'no_message']));
  expect(flow.posts(xDriver)).toEqual([]);
});

test('reads the message again when X does not give the keys at first', async () => {
  const { channelId, deliver, person } = await connectFixed();
  const lookup = 'GET /2/users/{id}/public_keys';
  flow.kinds.refuse(lookup, () => {
    flow.kinds.allow(lookup);
    return postRefused({ status: 503 });
  });
  await deliver({ encoded_event: person.encrypt('hello') });
  await settledOutcomes({ channelId, events: 1 });

  expect(flow.posts(xDriver)).toEqual([{ person: PERSON, text: 'Got it' }]);
});

test('stores the encrypted reply before it is sent, and a resend is the same message', async () => {
  const { channelId, write } = await flow.connect({ driver: xDriver });
  const stored: unknown[] = [];
  let failures = 0;
  flow.kinds.refuse(xDriver.postMethod, () => {
    failures += 1;
    if (failures === 2) flow.kinds.allow(xDriver.postMethod);
    return postRefused({ status: 503 });
  });
  await write({ text: 'hi' });
  const watch = async () => {
    const row = await db.ChannelDelivery.findOne({
      where: { status: 'pending' },
    });
    if (row?.payload && 'requests' in row.payload) stored.push(row.payload);
  };
  const settled = settledOutcomes({ channelId, events: 1 });
  while (failures < 2) {
    await watch();
    await new Promise(setImmediate);
  }
  await settled;

  const bodies = requestsTo(xDriver.postMethod).map(({ payload }) => {
    return Object(payload).body.message_id as string;
  });
  expect(bodies).toHaveLength(3);
  expect(new Set(bodies).size).toBe(1);
  expect(JSON.stringify(stored[0])).toContain(bodies[0]);
  expect(JSON.stringify(stored)).not.toContain('You said');
  expect(JSON.stringify(stored)).not.toContain('*secret*');
});

test.each([
  ['a rate limit that resets in an hour is final', 429, 1],
  ['an outage is resent whatever the rate limit', 503, 4],
])('%s', async (_name, status, attempts) => {
  const { channelId, write } = await flow.connect({ driver: xDriver });
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  flow.answerApiWith((request) => {
    return xApi.methodOf(request) === xDriver.postMethod
      ? { status, headers: { 'x-rate-limit-reset': reset }, body: {} }
      : undefined;
  });
  await write({ text: 'hi' });
  await settledOutcomes({ channelId, events: 1 });

  const event = await flow.eventOf('channels.delivery_failed');
  expect(event.data).toMatchObject({
    attempts,
    error: { meta: { provider_status: status } },
  });
});

test('asks a person who sends only an attachment to write instead', async () => {
  const { channelId, deliver, person } = await connectFixed({});
  const link = { attachment_type: 'url', url: 'https://example.com' } as const;
  await deliver({ encoded_event: person.encrypt('', [link]) });
  const outcomes = await settledOutcomes({ channelId, events: 1 });

  expect(outcomes[0].status).toBe('answered');
  expect(flow.posts(xDriver)).toHaveLength(1);
  expect(flow.modelRequests).toEqual([]);
});

test('answers though X refuses to accept the request again', async () => {
  flow.kinds.refuse(ACCEPT, () => {
    return postRefused({ status: 403 });
  });
  const { channelId, write } = await flow.connect({ driver: xDriver });
  await write({ text: 'hi' });
  await settledOutcomes({ channelId, events: 1 });
  flow.kinds.allow(ACCEPT);

  expect(flow.posts(xDriver)).toHaveLength(1);
});

test('a bot without its key version fails its messages, naming no credential', async () => {
  const { channelId, write } = await flow.connect({ driver: xDriver });
  const row = await db.Channel.findOne({
    where: { publicId: channelId },
    rejectOnEmpty: true,
  });
  await row.update({ config: { ...row.config, chat_key_version: null } });
  await write({ text: 'hi' });
  const outcomes = await settledInHaste({
    channelId,
    queue: 'channel_inbound',
  });

  expect(outcomes[0].status).toBe('failed');
  expect(JSON.stringify(outcomes)).not.toContain('*secret*');
});

test('a bot imported with its keys goes on with them, and registers none', async () => {
  const botId = '8811';
  const person = '77';
  const chat = await createChat();
  const registration = chat.generateKeypairs().publicKey;
  fakeX.keys.set(botId, [xKeyOf({ registration, version: '42' })]);
  const credentials = {
    ...xCredentials(botId),
    chat_private_keys: bytesToBase64(chat.exportKeys()),
  };
  const { admin, projectId } = flow.project;
  const agentId = await flow.createModelAgent();
  const actorId = await flow.project.post('/api/v1/actors', {
    project_id: projectId,
    name: 'Ana',
  });
  const sessionId = await flow.project.post('/api/v1/sessions', {
    agent_id: agentId,
    actor_id: actorId,
  });
  const channelId = 'chan_ImportedX';
  const imported = await admin
    .put(`/api/v1/channel-imports/${channelId}`)
    .send({
      project_id: projectId,
      kind: 'x',
      connection: {
        routing_key: botId,
        transport: 'webhook',
        config: {
          bot_user_id: botId,
          username: 'imported_bot',
          chat_key_version: '42',
          webhook_id: 'wh_old',
          subscription_id: 'sub_old',
        },
        credentials,
      },
      default: { action: 'agent', agent_id: agentId },
      addresses: [
        {
          id: 'addr_ImportedX',
          identifier: `x:dm:${person}`,
          actor_id: actorId,
          actor_bound: false,
        },
      ],
      conversations: [
        {
          address_id: 'addr_ImportedX',
          agent_id: agentId,
          session_id: sessionId,
          actor_id: null,
        },
      ],
    });
  expect(imported.status).toBe(200);
  expect(imported.text).not.toContain(credentials.chat_private_keys);
  const enabled = await admin
    .patch(`/api/v1/channels/${channelId}`)
    .send({ active: true });
  expect(enabled.body.config).toEqual({
    bot_user_id: botId,
    username: 'imported_bot',
    chat_key_version: '42',
  });

  await sendHook(
    await xDriver.message({
      account: Number(botId),
      channelId,
      person: Number(person),
      text: 'still there?',
      id: 1,
    })
  );
  await settledOutcomes({ channelId, events: 1 });

  expect(flow.posts(xDriver)).toEqual([
    { person, text: 'You said: still there?' },
  ]);
  expect((await sessionOf({ channelId })).publicId).toBe(sessionId);
  expect(requestsTo('POST /2/users/{id}/public_keys')).toEqual([]);
  expect((await outcomesOf(channelId))[0].status).toBe('answered');
});
