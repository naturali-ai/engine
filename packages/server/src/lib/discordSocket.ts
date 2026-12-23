import createDebug from 'debug';

import type { SocketStop } from './channelDefinition';
import { numberAt, parseJson, recordAt, textAt } from './discordPayload';
import { loggableError } from './loggableError';
import { isPlainObject } from './plainObject';

/**
 * One WebSocket to Discord's gateway, from `HELLO` to its close. The session it
 * serves may outlive it: another socket resumes it from `position`.
 */

const log = createDebug('naturali-engine:channel-socket');

const OPCODES = {
  dispatch: 0,
  heartbeat: 1,
  identify: 2,
  resume: 6,
  reconnect: 7,
  invalidSession: 9,
  hello: 10,
  heartbeatAck: 11,
} as const;

/** Ends the session at Discord. Any other code leaves it to be resumed. */
const CLOSE_OVER = 1000;
const CLOSE_RESUMABLE = 4000;

/** Closes after which only a fresh session works: a bad position, a timeout. */
const SESSION_LOST_CODES: readonly number[] = [4007, 4009];

const DEFAULT_HEARTBEAT_MS = 41_250;
/** From dialling to a session; past it the socket is given up. */
const HANDSHAKE_TIMEOUT_MS = 30_000;
/** How long a close waits for Discord's own. */
const CLOSE_TIMEOUT_MS = 1000;

/** Where a session goes on from. `READY` alone names the bot, so it is kept. */
export type GatewayPosition = {
  session_id: string;
  resume_url: string;
  sequence: number | null;
  bot_user_id: string;
};

export type GatewayDispatch = {
  type: string | null;
  data: Record<string, unknown>;
  botUserId: string;
};

type GatewaySocketArgs = {
  url: string;
  token: string;
  intents: number;
  position: GatewayPosition | null;
  /**
   * Takes one event, and answers whether it was stored. The position passes it
   * once this resolves.
   */
  onDispatch: (event: GatewayDispatch) => Promise<boolean>;
  /** A session began, an event was stored, or a heartbeat is due. */
  onPosition: (position: GatewayPosition) => Promise<void>;
  signal: AbortSignal;
};

export type GatewaySocketEnd = {
  /** `null` when nothing is left to resume. */
  position: GatewayPosition | null;
  /** Discord's close code; `null` when this side closed. */
  code: number | null;
  /** Whether a session was established. */
  connected: boolean;
};

const positionOfReady = (args: {
  data: Record<string, unknown>;
  sequence: number | null;
}): GatewayPosition | null => {
  const { data, sequence } = args;
  const sessionId = textAt({ value: data, key: 'session_id' });
  const resumeUrl = textAt({ value: data, key: 'resume_gateway_url' });
  const botUserId = textAt({
    value: recordAt({ value: data, key: 'user' }),
    key: 'id',
  });
  if (!sessionId || !resumeUrl || !botUserId) return null;
  return {
    session_id: sessionId,
    resume_url: resumeUrl,
    sequence,
    bot_user_id: botUserId,
  };
};

const closed = (socket: WebSocket): Promise<void> => {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, CLOSE_TIMEOUT_MS);
    socket.addEventListener('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
};

/** One socket under way. */
type Wire = {
  args: GatewaySocketArgs;
  socket: WebSocket;
  position: GatewayPosition | null;
  connected: boolean;
  /** Whether Discord answered the last heartbeat. */
  acked: boolean;
  ending: boolean;
  /** Settles once everything received so far is handled. */
  handled: Promise<void>;
  timers: Array<ReturnType<typeof setTimeout>>;
  finish: (code: number | null) => void;
};

const send = (wire: Wire, payload: { op: number; d: unknown }): void => {
  if (wire.socket.readyState === WebSocket.OPEN) {
    wire.socket.send(JSON.stringify(payload));
  }
};

/** Stops taking events, and closes from this side unless Discord did. */
const end = (
  wire: Wire,
  closing: { code: number } | { closedWith: number }
): void => {
  if (wire.ending) return;
  wire.ending = true;
  for (const timer of wire.timers) clearTimeout(timer);
  if ('closedWith' in closing) return wire.finish(closing.closedWith);
  const gone = closed(wire.socket);
  wire.socket.close(closing.code);
  void gone.then(() => {
    wire.finish(null);
  });
};

/** Runs after everything received before it; a failure ends the socket. */
const inOrder = (wire: Wire, work: () => Promise<void>): void => {
  wire.handled = wire.handled.then(work);
  wire.handled.catch(() => {
    end(wire, { code: CLOSE_RESUMABLE });
  });
};

// The sequence sent is the last one handled: Discord may forget what it covers.
const sendHeartbeat = (wire: Wire): void => {
  send(wire, { op: OPCODES.heartbeat, d: wire.position?.sequence ?? null });
};

const beat = (wire: Wire): void => {
  if (!wire.acked) {
    log('beat: no answer to the last heartbeat');
    end(wire, { code: CLOSE_RESUMABLE });
    return;
  }
  wire.acked = false;
  sendHeartbeat(wire);
  inOrder(wire, async () => {
    const { connected, position } = wire;
    if (position && connected) await wire.args.onPosition(position);
  });
};

/** Starts the heartbeat, and resumes the session there is or asks for one. */
const greet = (wire: Wire, hello: unknown): void => {
  const { intents, token } = wire.args;
  const interval =
    numberAt({ value: hello, key: 'heartbeat_interval' }) ??
    DEFAULT_HEARTBEAT_MS;
  // The first one at random, so that a fleet does not beat together.
  const first = setTimeout(() => {
    beat(wire);
    if (wire.ending) return;
    wire.timers.push(
      setInterval(() => {
        beat(wire);
      }, interval)
    );
  }, interval * Math.random());
  wire.timers.push(first);
  if (wire.position) {
    const { sequence, session_id } = wire.position;
    send(wire, { op: OPCODES.resume, d: { token, session_id, seq: sequence } });
    return;
  }
  const properties = {
    os: process.platform,
    browser: 'naturali-engine',
    device: 'naturali-engine',
  };
  send(wire, { op: OPCODES.identify, d: { token, intents, properties } });
};

const handle = async (wire: Wire, payload: unknown): Promise<void> => {
  const { args } = wire;
  const type = textAt({ value: payload, key: 't' });
  const data = recordAt({ value: payload, key: 'd' });
  const sequence = numberAt({ value: payload, key: 's' });
  let worthSaving = type === 'READY';
  if (type === 'READY') wire.position = positionOfReady({ data, sequence });
  const { position } = wire;
  if (!position) throw new Error('the gateway named no session');
  if (type === 'READY' || type === 'RESUMED') {
    wire.connected = true;
    log('handle: %s bot=%s', type, position.bot_user_id);
  } else {
    worthSaving = await args.onDispatch({
      type,
      data,
      botUserId: position.bot_user_id,
    });
  }
  wire.position = { ...position, sequence: sequence ?? position.sequence };
  if (worthSaving) await args.onPosition(wire.position);
};

const receive = (wire: Wire, payload: unknown): void => {
  switch (numberAt({ value: payload, key: 'op' })) {
    case OPCODES.dispatch:
      inOrder(wire, () => {
        return handle(wire, payload);
      });
      return;
    case OPCODES.hello:
      greet(wire, recordAt({ value: payload, key: 'd' }));
      return;
    case OPCODES.heartbeat:
      sendHeartbeat(wire);
      return;
    case OPCODES.heartbeatAck:
      wire.acked = true;
      return;
    case OPCODES.reconnect:
      end(wire, { code: CLOSE_RESUMABLE });
      return;
    case OPCODES.invalidSession:
      inOrder(wire, async () => {
        if (!isPlainObject(payload) || payload.d !== true) wire.position = null;
      });
      end(wire, { code: CLOSE_RESUMABLE });
  }
};

/** Follows the socket and the signal; what it answers stops following. */
const listen = (wire: Wire): (() => void) => {
  const { args, socket } = wire;
  const { signal } = args;
  socket.addEventListener('message', (event) => {
    if (!wire.ending) receive(wire, parseJson(String(event.data)));
  });
  // A `close` always follows an `error`.
  socket.addEventListener('close', (event) => {
    end(wire, { closedWith: event.code });
  });
  const handshake = setTimeout(() => {
    if (!wire.connected) end(wire, { code: CLOSE_RESUMABLE });
  }, HANDSHAKE_TIMEOUT_MS);
  wire.timers.push(handshake);
  const onAbort = (): void => {
    const over = signal.reason === ('over' satisfies SocketStop);
    end(wire, { code: over ? CLOSE_OVER : CLOSE_RESUMABLE });
  };
  if (signal.aborted) onAbort();
  signal.addEventListener('abort', onAbort);
  return () => {
    signal.removeEventListener('abort', onAbort);
  };
};

/**
 * Runs one socket. It resolves once every event it took is handled, and throws
 * when one could not be: the position stays before it, so it is replayed.
 */
export const runGatewaySocket = async (
  args: GatewaySocketArgs
): Promise<GatewaySocketEnd> => {
  let finish: Wire['finish'] = () => {};
  const finished = new Promise<number | null>((resolve) => {
    finish = resolve;
  });
  const wire: Wire = {
    args,
    socket: new WebSocket(args.url),
    position: args.position,
    connected: false,
    acked: true,
    ending: false,
    handled: Promise.resolve(),
    timers: [],
    finish,
  };
  const unlisten = listen(wire);
  const code = await finished;
  unlisten();
  await wire.handled.catch((error: unknown) => {
    log('runGatewaySocket: an event was not taken %o', loggableError(error));
    throw error;
  });
  const lost = code !== null && SESSION_LOST_CODES.includes(code);
  return {
    position: lost ? null : wire.position,
    code,
    connected: wire.connected,
  };
};
