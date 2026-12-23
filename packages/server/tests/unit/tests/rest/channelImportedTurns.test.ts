import { db } from 'src/db';

import {
  sendHook,
  sessionOf,
  settledOutcomes,
} from '../../fixtures/channels/channelFlow';
import { TELEGRAM_WEBHOOK_KEY } from '../../fixtures/channels/fixtureKinds';
import { startChannelFlow } from '../../fixtures/channels/flowSetup';
import { telegramSecretToken } from '../../fixtures/channels/telegramChannel';

// A conversation an operator imports goes on in the session it had.

const ACCOUNT = 8800;
const GROUP = -8800;
const STATE = { greeted: true };

let flow: Awaited<ReturnType<typeof startChannelFlow>>;
let update = 8000;

beforeAll(async () => {
  flow = await startChannelFlow({ prefix: 'chimported' });
});

afterAll(async () => {
  await flow.stop();
});

beforeEach(() => {
  flow.reset();
});

/** A session under way, its actor and agent, as an import names them. */
const openSession = async (firstText: string) => {
  const { project } = flow;
  const agentId = await flow.createModelAgent();
  const actorId = await project.post('/api/v1/actors', {
    project_id: project.projectId,
    name: 'Ana',
  });
  const sessionId = await project.post('/api/v1/sessions', {
    agent_id: agentId,
    actor_id: actorId,
  });
  await project.post(`/api/v1/sessions/${sessionId}/messages`, {
    message: firstText,
  });
  return { agentId, actorId, sessionId };
};

/** Imports a channel holding one conversation, and enables it. */
const importChannel = async (args: {
  account: number;
  agentId: string;
  address: Record<string, unknown>;
  conversation: Record<string, unknown>;
}): Promise<string> => {
  const { account, address, agentId, conversation } = args;
  const { admin, projectId } = flow.project;
  const channelId = `chan_Turns${account}`;
  const addressId = `addr_Turns${account}`;
  const imported = await admin
    .put(`/api/v1/channel-imports/${channelId}`)
    .send({
      project_id: projectId,
      kind: 'telegram',
      connection: {
        routing_key: String(account),
        transport: 'webhook',
        config: { username: 'imported_bot', joins_groups: true },
        credentials: { bot_token: `${account}:secret` },
      },
      default: { action: 'agent', agent_id: agentId },
      addresses: [{ id: addressId, ...address }],
      conversations: [
        {
          address_id: addressId,
          agent_id: agentId,
          state: STATE,
          ...conversation,
        },
      ],
    });
  expect(imported.status).toBe(200);
  const enabled = await admin
    .patch(`/api/v1/channels/${channelId}`)
    .send({ active: true });
  expect(enabled.status).toBe(200);
  return channelId;
};

const write = (args: {
  account: number;
  channelId: string;
  chat: Record<string, unknown>;
  text: string;
  person: number;
}) => {
  update += 1;
  return sendHook({
    path: `/hooks/channels/telegram/${args.channelId}`,
    headers: {
      'x-telegram-bot-api-secret-token': telegramSecretToken({
        webhookKey: TELEGRAM_WEBHOOK_KEY,
        botId: String(args.account),
      }),
    },
    body: JSON.stringify({
      update_id: update,
      message: {
        message_id: update,
        date: 1_700_000_000,
        from: { id: args.person, is_bot: false, first_name: 'Ana' },
        chat: args.chat,
        text: args.text,
        entities: [{ type: 'mention' }],
      },
    }),
  });
};

/** What the import left is what answered: its session, actor and history. */
const expectContinued = async (args: {
  channelId: string;
  sessionId: string;
  actorId: string;
  firstText: string;
}) => {
  const outcomes = await settledOutcomes({
    channelId: args.channelId,
    events: 1,
  });
  expect(
    outcomes.map(({ status, code }) => {
      return [status, code];
    })
  ).toEqual([['answered', null]]);
  const session = await sessionOf({ channelId: args.channelId });
  expect(session.publicId).toBe(args.sessionId);
  expect(flow.modelRequests).toHaveLength(1);
  expect(JSON.stringify(flow.modelRequests[0].messages)).toContain(
    args.firstText
  );
  const channel = await db.Channel.findOne({
    where: { publicId: args.channelId },
    rejectOnEmpty: true,
  });
  const conversations = await db.ChannelConversation.findAll({
    where: { channelId: channel.id as number },
  });
  expect(
    conversations.map(({ state }) => {
      return state;
    })
  ).toEqual([STATE]);
  const read = await flow.project.admin.get(
    `/api/v1/sessions/${args.sessionId}`
  );
  expect(read.body.actor_id).toBe(args.actorId);
};

test('a person’s imported conversation goes on in its session', async () => {
  const account = ACCOUNT + 1;
  const firstText = 'my order is 118';
  const { actorId, agentId, sessionId } = await openSession(firstText);
  const channelId = await importChannel({
    account,
    agentId,
    address: {
      identifier: `telegram:dm:${account}`,
      actor_id: actorId,
      actor_bound: true,
    },
    conversation: { session_id: sessionId, actor_id: null },
  });

  await write({
    account,
    channelId,
    person: account,
    chat: { id: account, type: 'private' },
    text: 'where is it?',
  }).expect(200);

  await expectContinued({ channelId, sessionId, actorId, firstText });
});

test('a shared place’s imported conversation goes on as its own actor', async () => {
  const account = ACCOUNT + 2;
  const firstText = 'lunch is at noon';
  const { actorId, agentId, sessionId } = await openSession(firstText);
  const channelId = await importChannel({
    account,
    agentId,
    address: {
      identifier: `telegram:group:${GROUP}`,
      actor_id: null,
      actor_bound: false,
    },
    conversation: { session_id: sessionId, actor_id: actorId },
  });

  await write({
    account,
    channelId,
    person: 5,
    chat: { id: GROUP, type: 'supergroup', title: 'Team' },
    text: 'when is lunch?',
  }).expect(200);

  await expectContinued({ channelId, sessionId, actorId, firstText });
});
