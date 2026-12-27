import { db } from 'src/db';
import {
  deliveryQueue,
  inboundQueue,
  turnQueue,
} from 'src/lib/channelQueueNames';

import { testClient } from '../../testClient';
import { pollFor, pollUntil } from '../poll';
import type { ProviderRequest } from './connectedKinds';
import type {
  HookRequest,
  KindDriver,
  PersonMessage,
  ProviderServers,
} from './kindDrivers';

/** Sends a provider's request to the deployment's public hook. */
export const sendHook = (request: HookRequest) => {
  const sent = testClient.post(request.path).type('application/json');
  for (const [name, value] of Object.entries(request.headers)) {
    sent.set(name, value);
  }
  return sent.send(request.body);
};

/** Has the provider tell the deployment of a message; a socket acknowledges none. */
export const tell = async (args: {
  driver: KindDriver;
  message: PersonMessage;
  servers: ProviderServers;
}): Promise<{ status: number }> => {
  const { driver, message, servers } = args;
  if ('message' in driver) return sendHook(await driver.message(message));
  driver.say({ message, servers });
  return { status: 200 };
};

/** The answers the provider took, in order. */
export const postsOf = (args: {
  driver: KindDriver;
  requests: readonly ProviderRequest[];
}): Array<{ person: string; text: string }> => {
  return args.requests
    .filter(({ method }) => {
      return method === args.driver.postMethod;
    })
    .map(({ payload }) => {
      return args.driver.readPost(payload);
    });
};

/** The outcomes of a channel's events, oldest first. */
export const outcomesOf = async (channelId: string) => {
  const channel = await db.Channel.findOne({
    where: { publicId: channelId },
    rejectOnEmpty: true,
  });
  const rows = await db.ChannelInbound.findAll({
    where: { channelId: channel.id as number },
    order: [['id', 'ASC']],
  });
  return rows.map(({ status, reason, error, raw, turn, source }) => {
    return { status, reason, code: error?.code ?? null, raw, turn, source };
  });
};

/** For each answer, oldest first, the position of the event it replies to. */
export const repliedEvents = async (channelId: string) => {
  const channel = await db.Channel.findOne({
    where: { publicId: channelId },
    rejectOnEmpty: true,
  });
  const where = { channelId: channel.id as number };
  const events = await db.ChannelInbound.findAll({
    where,
    order: [['id', 'ASC']],
  });
  const answers = await db.ChannelDelivery.findAll({
    where,
    order: [['id', 'ASC']],
  });
  return answers.map(({ answersMessageId }) => {
    return events.findIndex(({ messageId }) => {
      return messageId !== null && messageId === answersMessageId;
    });
  });
};

/**
 * The channel queues' items, each with its attempts and latest failure, and
 * what the test logged: `setupEachFile.ts` mutes the only copy of an
 * unexpected error.
 */
const explainUnsettled = async () => {
  const items = await db.QueueItem.findAll({
    where: { queue: [inboundQueue.name, turnQueue.name, deliveryQueue.name] },
    attributes: [
      'queue',
      'payload',
      'attempts',
      'failures',
      'error',
      'availableAt',
      'claimedAt',
      'failedAt',
    ],
    order: [['id', 'ASC']],
  });
  // eslint-disable-next-line no-console
  return { items, logged: jest.mocked(console.error).mock.calls };
};

/** Waits until every event of the channel is settled and every answer posted. */
export const settledOutcomes = async (args: {
  channelId: string;
  events: number;
}) => {
  const outcomes = await pollUntil({
    read: () => {
      return outcomesOf(args.channelId);
    },
    done: (rows) => {
      return (
        rows.length >= args.events &&
        rows.every(({ status }) => {
          return status !== 'pending';
        })
      );
    },
    explain: explainUnsettled,
  });
  await pollUntil({
    read: () => {
      return db.ChannelDelivery.count({ where: { status: 'pending' } });
    },
    done: (pending) => {
      return pending === 0;
    },
    explain: explainUnsettled,
  });
  return outcomes;
};

/** Lets every waiting attempt of a queue run now, until the events settle. */
export const settledInHaste = async (args: {
  channelId: string;
  queue: string;
}) => {
  const channel = await db.Channel.findOne({
    where: { publicId: args.channelId },
    rejectOnEmpty: true,
  });
  await pollUntil({
    read: async () => {
      await db.QueueItem.update(
        { availableAt: new Date() },
        { where: { queue: args.queue, leaseExpiresAt: null } }
      );
      return db.ChannelInbound.count({
        where: { channelId: channel.id as number, status: 'pending' },
      });
    },
    done: (pending) => {
      return pending === 0;
    },
  });
  return settledOutcomes({ channelId: args.channelId, events: 1 });
};

/** The session the channel keeps with an address, once it has one. */
export const sessionOf = (args: {
  channelId: string;
}): Promise<InstanceType<(typeof db)['Session']>> => {
  return pollFor({
    read: () => {
      return db.ChannelConversation.findOne({
        include: [
          {
            model: db.Channel,
            as: 'channel',
            where: { publicId: args.channelId },
          },
          { model: db.Session, as: 'session' },
        ],
      });
    },
    pick: (row) => {
      return row?.session ?? undefined;
    },
  });
};
