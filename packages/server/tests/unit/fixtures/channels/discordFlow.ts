import { settledOutcomes } from './channelFlow';
import { POST_MESSAGE } from './discordServer';
import { botUserOf } from './discordServerGateway';
import { DIRECT_CHANNEL_PREFIX } from './discordServerRoutes';
import type { startChannelFlow } from './flowSetup';
import { KIND_DRIVERS, type KindDriver } from './kindDrivers';
import { textAt } from './providerPayload';

type Flow = Awaited<ReturnType<typeof startChannelFlow>>;

export const discordDriver = KIND_DRIVERS.find(({ kind }) => {
  return kind === 'discord';
}) as KindDriver;

export const GUILD = '5000';
export const ALL_MODES = { dms: true, mention_threads: true };

let lastId = 100_000;
/** An id nothing else of the run has: a process remembers what an id names. */
export const nextId = (): string => {
  lastId += 1;
  return String(lastId);
};

/** A Discord channel of a test's own, and what people write to its bot. */
export const connectDiscord = async (args: {
  flow: Flow;
  default?: Record<string, unknown>;
  agent?: Record<string, unknown>;
  modes?: Record<string, boolean>;
  body?: Record<string, unknown>;
}) => {
  const { flow } = args;
  const connected = await flow.connect({
    driver: discordDriver,
    default: args.default,
    agent: args.agent,
    body: { config: { modes: args.modes ?? ALL_MODES }, ...args.body },
  });
  const application = String(connected.account);
  const botUserId = botUserOf(application);
  const say = (message: Record<string, unknown>) => {
    flow.discord.say(application, { type: 'MESSAGE_CREATE', data: message });
  };

  const message = (over: Record<string, unknown>) => {
    return {
      id: nextId(),
      type: 0,
      author: { id: '42', username: 'ana' },
      content: 'hi',
      mentions: [],
      mention_roles: [],
      attachments: [],
      ...over,
    };
  };

  return {
    ...connected,
    application,
    botUserId,
    say,
    /** A direct message; its author is `author.id`. */
    direct: (over: Record<string, unknown> = {}) => {
      const written = message(over);
      const author = textAt({ value: written.author, key: 'id' });
      const direct = {
        channel_id: `${DIRECT_CHANNEL_PREFIX}${author}`,
        ...written,
      };
      say(direct);
      return direct;
    },
    /** A message in a server, with no mention unless `over` holds one. */
    inServer: (over: Record<string, unknown> = {}) => {
      const written = {
        guild_id: GUILD,
        channel_id: nextId(),
        member: { roles: [], nick: 'Aninha' },
        ...message(over),
      };
      say(written);
      return written;
    },
    /** The bot named, and then `text`. */
    naming: (text = '') => {
      return {
        content: `<@${botUserId}> ${text}`.trim(),
        mentions: [{ id: botUserId, username: 'bot' }],
      };
    },
    /** How each event ended, once `events` have: status, and reason or code. */
    ends: async (events: number) => {
      const outcomes = await settledOutcomes({
        channelId: connected.channelId,
        events,
      });
      return outcomes.map(({ code, reason, status }) => {
        return [status, reason ?? code];
      });
    },
  };
};

/** What was posted to Discord: where, what, and who may be notified. */
export const postedTo = (flow: Flow) => {
  return flow.kinds.requests
    .filter(({ method }) => {
      return method === POST_MESSAGE;
    })
    .map(({ payload }) => {
      const { allowed_mentions, channel_id, content } = Object(payload);
      return { channel: channel_id, content, mentions: allowed_mentions };
    });
};
