import crypto from 'node:crypto';

import { Op } from '@ttoss/postgresdb';
import { db } from 'src/db';

import type { testClient } from '../../testClient';
import { authenticatedTestClient } from '../../testClient';
import { createProjectPolicy } from '../bootstrap';
import { pollUntil } from '../poll';
import { sendHook } from './channelFlow';
import { startChannelFlow } from './flowSetup';
import {
  type KindDriver,
  WEBHOOK_DRIVERS,
  type WebhookDriver,
} from './kindDrivers';

/** The app and the chats of people who link a channel address to their actor. */

export const LINK_ROUTE = '/api/v1/actor-auth/link/channel-code';

const AUDIENCE = 'https://app.example.com';
const SAVED_ENV = ['TOOL_ASSERTION_PRIVATE_KEY', 'ACTOR_TOKEN_AUDIENCE'];

export const DECLINED =
  'Nothing was linked. To link this chat, ask the app for a new code.';
export const INVALID =
  'This code does not work: it is wrong, used or expired. Ask the app for a new one and send it here.';

export const telegram = WEBHOOK_DRIVERS.find(({ kind }) => {
  return kind === 'telegram';
}) as WebhookDriver;

let person = 50_000;

/** A number nothing else of the run has. */
export const nextPerson = (): number => {
  person += 1;
  return person;
};

/** The actor's latest link. */
export const storedLink = async (
  actorId: string
): Promise<InstanceType<(typeof db)['ActorChannelLink']>> => {
  const actor = await db.Actor.findOne({
    where: { publicId: actorId },
    rejectOnEmpty: true,
  });
  return db.ActorChannelLink.findOne({
    where: { actorId: actor.id as number },
    order: [['id', 'DESC']],
    rejectOnEmpty: true,
  });
};

type Flow = Awaited<ReturnType<typeof startChannelFlow>>;

/** Runs `send` and waits for its events alone: a link erases those before it. */
const settling = async (args: {
  channelId: string;
  events?: number;
  send: () => Promise<unknown>;
}): Promise<Array<{ raw: object | null; reason: string | null }>> => {
  const channel = await db.Channel.findOne({
    where: { publicId: args.channelId },
    rejectOnEmpty: true,
  });
  const where = { channelId: channel.id as number };
  const last = (await db.ChannelInbound.max('id', { where })) as number | null;
  await args.send();
  const rows = await pollUntil({
    read: () => {
      return db.ChannelInbound.findAll({
        where: { ...where, id: { [Op.gt]: last ?? 0 } },
        order: [['id', 'ASC']],
      });
    },
    done: (found) => {
      return (
        found.length === (args.events ?? 1) &&
        found.every(({ status }) => {
          return status !== 'pending';
        })
      );
    },
  });
  await pollUntil({
    read: () => {
      return db.ChannelDelivery.count({ where: { status: 'pending' } });
    },
    done: (pending) => {
      return pending === 0;
    },
  });
  return rows.map(({ raw, reason }) => {
    return { raw, reason };
  });
};

/** The app's side: actors, their credentials and codes, and what is stored. */
const appOf = (args: { flow: Flow; linkPolicy: string }) => {
  const { flow, linkPolicy } = args;
  const createActor = async (
    body: Record<string, unknown> = {}
  ): Promise<string> => {
    return flow.project.post('/api/v1/actors', {
      project_id: flow.project.projectId,
      name: `Ana ${nextPerson()}`,
      ...body,
    });
  };

  /** The person's own credential, as the app holds it. */
  const tokenOf = async (
    actorId: string,
    policyIds = [linkPolicy]
  ): Promise<string> => {
    const res = await flow.project.admin.post('/api/v1/actor-tokens').send({
      actor_id: actorId,
      audience: AUDIENCE,
      policy_ids: policyIds,
    });
    expect(res.status).toBe(201);
    return res.body.access_token;
  };

  const askCode = async (args: {
    actorId: string;
    channelId: string;
    language?: unknown;
    bringCases?: unknown;
  }): Promise<Awaited<ReturnType<(typeof testClient)['post']>>> => {
    return authenticatedTestClient(await tokenOf(args.actorId))
      .post(LINK_ROUTE)
      .send({
        channel_id: args.channelId,
        language: args.language,
        bring_cases: args.bringCases,
      });
  };

  const codeFor = async (args: {
    actorId: string;
    channelId: string;
    language?: string;
    bringCases?: boolean;
  }): Promise<string> => {
    const res = await askCode(args);
    expect(res.status).toBe(201);
    return res.body.code;
  };

  const addressOf = async (identifier: string) => {
    const res = await flow.project.admin.get(
      `/api/v1/addresses?project_id=${flow.project.projectId}&identifier=${identifier}`
    );
    expect(res.status).toBe(200);
    return res.body.data[0] ?? null;
  };

  const statusOf = async (path: string): Promise<number> => {
    return (await flow.project.admin.get(path)).status;
  };

  return { createActor, tokenOf, askCode, codeFor, addressOf, statusOf };
};

/** One person's chat with a connected channel. */
const chatOfPerson = (args: {
  flow: Flow;
  driver: KindDriver;
  connected: Awaited<ReturnType<Flow['connect']>>;
}) => {
  const { connected, driver, flow } = args;
  const { channelId } = connected;
  return (own: number) => {
    return {
      person: own,
      identifier: driver.identifier({
        account: connected.account,
        person: own,
      }),
      /** Sends a text and answers what the chat reads back. */
      say: async (text: string): Promise<string[]> => {
        const before = flow.posts(driver).length;
        await settling({
          channelId,
          send: () => {
            return connected.write({ text, person: own });
          },
        });
        return flow
          .posts(driver)
          .slice(before)
          .map((post) => {
            expect(post.person).toBe(String(own));
            return post.text;
          });
      },
    };
  };
};

const chatStarter = (flow: Flow) => {
  /** A channel, Telegram's unless told, and one person's chat with it. */
  return async (
    args: {
      person?: number;
      language?: string;
      driver?: KindDriver;
      agent?: Record<string, unknown>;
    } = {}
  ) => {
    const { driver = telegram } = args;
    const connected = await flow.connect({
      driver,
      agent: args.agent,
      default: args.language ? { language: args.language } : undefined,
    });
    const { channelId } = connected;
    const chatOf = chatOfPerson({ flow, driver, connected });
    return {
      ...connected,
      chatOf,
      ...chatOf(args.person ?? nextPerson()),
      /** Several messages at once, each from its own chat. */
      sayAtOnce: async (messages: Array<{ text: string; person: number }>) => {
        const before = flow.posts(telegram).length;
        await settling({
          channelId,
          events: messages.length,
          send: () => {
            return Promise.all(messages.map(connected.write));
          },
        });
        return flow.posts(telegram).slice(before);
      },
      /** A message with more than its text: the chat it is in, or what it quotes. */
      sayRaw: async (message: {
        text: string;
        person: number;
        fields: Record<string, unknown>;
      }) => {
        const before = flow.posts(telegram).length;
        const request = await telegram.message({
          account: connected.account,
          channelId,
          id: 700_000 + nextPerson(),
          person: message.person,
          text: message.text,
        });
        const body = JSON.parse(request.body);
        Object.assign(body.message, message.fields);
        const [outcome] = await settling({
          channelId,
          send: () => {
            return sendHook({ ...request, body: JSON.stringify(body) });
          },
        });
        const posts = flow.posts(telegram).slice(before);
        return {
          outcome,
          texts: posts.map(({ text }) => {
            return text;
          }),
        };
      },
    };
  };
};

/** Signs tokens with a key of the run's own; resolves what puts it back. */
const withTokenKey = (): (() => void) => {
  const saved = SAVED_ENV.map((name) => {
    return [name, process.env[name]] as const;
  });
  process.env.TOOL_ASSERTION_PRIVATE_KEY = crypto
    .generateKeyPairSync('ed25519')
    .privateKey.export({ type: 'pkcs8', format: 'pem' })
    .toString();
  process.env.ACTOR_TOKEN_AUDIENCE = AUDIENCE;
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
};

export const startLinkFlow = async (args: { prefix: string }) => {
  const restore = withTokenKey();
  const flow = await startChannelFlow(args);
  const linkPolicy = await createProjectPolicy({
    adminToken: flow.project.adminToken,
    projectId: flow.project.projectId,
    actions: ['actor-auth:CreateActorChannelLinkCode'],
  });
  return {
    flow,
    linkPolicy,
    ...appOf({ flow, linkPolicy }),
    startChat: chatStarter(flow),
    settling,
    stop: async () => {
      await flow.stop();
      restore();
    },
  };
};
