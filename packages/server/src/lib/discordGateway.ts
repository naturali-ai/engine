import { setTimeout as sleep } from 'node:timers/promises';

import createDebug from 'debug';

import type { SocketRefusal, SocketSession } from './channelDefinition';
import { botTokenOf, modesOf } from './discordConnection';
import { rememberChannel, rememberServer } from './discordDirectory';
import { discordEventOf } from './discordMessages';
import { numberAt, textAt } from './discordPayload';
import { callDiscord } from './discordRest';
import {
  type GatewayDispatch,
  type GatewayPosition,
  type GatewaySocketEnd,
  runGatewaySocket,
} from './discordSocket';
import { loggableError } from './loggableError';

/**
 * Holds a Discord channel's gateway session over as many sockets as it takes.
 * Discord replays what a session missed to the socket that resumes it, so the
 * position saved never passes an event that is not stored.
 */

const log = createDebug('naturali-engine:channel-socket');

const INTENTS = {
  guilds: 1 << 0,
  guildMessages: 1 << 9,
  directMessages: 1 << 12,
  /** Privileged: the owner of the application enables it. */
  messageContent: 1 << 15,
} as const;

/** Only what the modes need, so direct messages alone ask no privileged intent. */
const intentsOf = (config: Record<string, unknown>): number => {
  const modes = modesOf(config);
  return (
    (modes.dms ? INTENTS.directMessages : 0) |
    (modes.mention_threads
      ? INTENTS.guilds | INTENTS.guildMessages | INTENTS.messageContent
      : 0)
  );
};

const REJECTED = {
  reason: 'gateway_rejected',
  message: 'Discord refused the bot’s connection.',
};

/** The closes no reconnection fixes, by Discord's code. */
const REFUSALS = new Map<number, Omit<SocketRefusal, 'providerCode'>>([
  [
    4004,
    {
      reason: 'invalid_bot_token',
      message: 'Discord rejected the bot token.',
    },
  ],
  [4010, REJECTED],
  [4011, REJECTED],
  [4012, REJECTED],
  [4013, REJECTED],
  [
    4014,
    {
      reason: 'disallowed_intents',
      message:
        '`mention_threads` needs the Message Content intent, which is not enabled on the application’s Bot page.',
    },
  ],
]);

const refusalOf = (code: number | null): SocketRefusal | null => {
  const refusal = code === null ? undefined : REFUSALS.get(code);
  return refusal ? { ...refusal, providerCode: code } : null;
};

const savedPosition = (
  state: Record<string, unknown> | null
): GatewayPosition | null => {
  const sessionId = textAt({ value: state, key: 'session_id' });
  const resumeUrl = textAt({ value: state, key: 'resume_url' });
  const botUserId = textAt({ value: state, key: 'bot_user_id' });
  if (!sessionId || !resumeUrl || !botUserId) return null;
  return {
    session_id: sessionId,
    resume_url: resumeUrl,
    sequence: numberAt({ value: state, key: 'sequence' }),
    bot_user_id: botUserId,
  };
};

const socketUrl = (url: string): string => {
  return `${url.replace(/\/+$/, '')}/?v=10&encoding=json`;
};

const publishedUrl = async (token: string): Promise<string> => {
  const answer = await callDiscord({ token, method: 'GET', path: '/gateway' });
  const url = textAt({ value: answer, key: 'url' });
  if (!url) throw new Error('Discord named no gateway');
  return url;
};

/** One second, doubling to a minute while no session is established. */
const reconnectDelayMs = (attempt: number): number => {
  return Math.min(60_000, 1000 * 2 ** attempt);
};

/** Waits, or returns at once when told to close. */
const pause = async (args: {
  ms: number;
  signal: AbortSignal;
}): Promise<void> => {
  await sleep(args.ms, undefined, { signal: args.signal }).catch(() => {});
};

/** Stores a message someone wrote, and notes the channels Discord tells of. */
const takeEvent = async (args: {
  event: GatewayDispatch;
  session: SocketSession;
}): Promise<boolean> => {
  const { session } = args;
  const { botUserId, data, type } = args.event;
  if (type === 'GUILD_CREATE') rememberServer(data);
  if (type === 'THREAD_CREATE' || type === 'CHANNEL_CREATE') {
    rememberChannel(data);
  }
  if (type !== 'MESSAGE_CREATE') return false;
  const inbound = await discordEventOf({
    channel: session.channel,
    botUserId,
    message: data,
  });
  if (!inbound) return false;
  await session.onEvent(inbound);
  return true;
};

/** One socket, resuming `position`; an end with no session when it never dialled. */
const connectOnce = async (args: {
  session: SocketSession;
  position: GatewayPosition | null;
}): Promise<GatewaySocketEnd> => {
  const { position, session } = args;
  const token = botTokenOf(session.channel);
  let url: string;
  try {
    url = position?.resume_url ?? (await publishedUrl(token));
  } catch (error) {
    log('connectOnce: no gateway %o', loggableError(error));
    return { position, code: null, connected: false };
  }
  return runGatewaySocket({
    url: socketUrl(url),
    token,
    intents: intentsOf(session.channel.config),
    position,
    signal: session.signal,
    onDispatch: (event) => {
      return takeEvent({ event, session });
    },
    onPosition: session.saveResumeState,
  });
};

/** The `run` of the kind's socket: it returns once told to close, or refused. */
export const holdGateway = async (
  session: SocketSession
): Promise<SocketRefusal | void> => {
  const { channel, signal } = session;
  let position = savedPosition(session.resumeState);
  let attempt = 0;
  while (!signal.aborted) {
    const end = await connectOnce({ session, position });
    log('holdGateway: channel=%s closed code=%s', channel.id, end.code);
    ({ position } = end);
    const refusal = refusalOf(end.code);
    if (refusal) return refusal;
    if (position) await session.saveResumeState(position);
    attempt = end.connected ? 0 : attempt + 1;
    await pause({ ms: reconnectDelayMs(attempt), signal });
  }
};
