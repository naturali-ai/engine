import type { WebSocket, WebSocketServer } from 'ws';

import { recordAt, textAt } from './providerPayload';

export const applicationOfToken = (token: string): string => {
  return token.split('.')[0];
};

/** The bot's own user, told apart from its application. */
export const botUserOf = (applicationId: string): string => {
  return `77${applicationId}`;
};

type Event = { sequence: number; type: string; data: object };

/** One session, which outlives its sockets unless one closed it for good. */
type Session = {
  id: string;
  application: string;
  events: Event[];
  socket: WebSocket | null;
  over: boolean;
};

/** One greeting a client sent: a fresh session, or one it resumes. */
export type Greeting = {
  application: string;
  type: 'identify' | 'resume';
  token: string;
  intents: number | null;
  sequence: number | null;
};

const CLOSE_OVER = [1000, 1001];

const sendEvent = (args: { socket: WebSocket; event: Event }): void => {
  const { data, sequence, type } = args.event;
  args.socket.send(JSON.stringify({ op: 0, t: type, s: sequence, d: data }));
};

type Said = { type: string; data: object };

const say = (session: Session, said: Said): void => {
  const event = { sequence: session.events.length + 1, ...said };
  session.events.push(event);
  if (session.socket) sendEvent({ socket: session.socket, event });
};

/** What a test reads of the gateway, and how it has it behave. */
const createState = () => {
  return {
    sessions: [] as Session[],
    greetings: [] as Greeting[],
    heartbeats: [] as Array<number | null>,
    /** The code each socket closed with, in order. */
    closes: [] as Array<{ application: string; code: number }>,
    /** What a bot missed while it had no session: said once it has one. */
    waiting: new Map<string, Said[]>(),
    /** The close code a bot's greeting is met with, until removed. */
    refusals: new Map<string, number>(),
    options: { heartbeatMs: 45_000, acknowledges: true, greets: true },
    /** Sockets opened, greeted or not. */
    opened: { count: 0 },
    live: new Map<string, number>(),
    /** The most sockets one bot ever had open at once. */
    most: { atOnce: 0 },
  };
};

type State = ReturnType<typeof createState>;

const attach = (args: {
  state: State;
  session: Session;
  socket: WebSocket;
}): void => {
  const { session, socket, state } = args;
  const { application } = session;
  const { closes, live, most } = state;
  session.socket = socket;
  const open = (live.get(application) ?? 0) + 1;
  live.set(application, open);
  most.atOnce = Math.max(most.atOnce, open);
  socket.on('close', (code) => {
    closes.push({ application, code });
    live.set(application, (live.get(application) ?? 1) - 1);
    if (session.socket === socket) session.socket = null;
    if (CLOSE_OVER.includes(code)) session.over = true;
  });
};

type Greeted = { state: State; socket: WebSocket; greeting: Greeting };

const identify = (args: Greeted & { resumeUrl: string }): void => {
  const { socket, state } = args;
  const { application } = args.greeting;
  const session: Session = {
    id: `session-${state.sessions.length}`,
    application,
    events: [],
    socket: null,
    over: false,
  };
  state.sessions.push(session);
  attach({ state, session, socket });
  say(session, {
    type: 'READY',
    data: {
      session_id: session.id,
      resume_gateway_url: args.resumeUrl,
      user: { id: botUserOf(application) },
    },
  });
  for (const said of state.waiting.get(application) ?? []) say(session, said);
  state.waiting.delete(application);
};

const resume = (args: Greeted & { sessionId: string | null }): void => {
  const { greeting, sessionId, socket, state } = args;
  const session = state.sessions.find(({ id }) => {
    return id === sessionId;
  });
  if (!session || session.over) {
    socket.send(JSON.stringify({ op: 9, d: false }));
    return;
  }
  attach({ state, session, socket });
  for (const event of session.events) {
    if (event.sequence > (greeting.sequence ?? 0)) sendEvent({ socket, event });
  }
  say(session, { type: 'RESUMED', data: {} });
};

const greetingOf = (payload: unknown): Greeting => {
  const data = recordAt({ value: payload, key: 'd' });
  const token = textAt({ value: data, key: 'token' }) ?? '';
  const identifies = data.intents !== undefined;
  return {
    application: applicationOfToken(token),
    token,
    type: identifies ? 'identify' : 'resume',
    intents: identifies ? Number(data.intents) : null,
    sequence: identifies ? null : Number(data.seq ?? 0),
  };
};

const hear = (args: {
  state: State;
  socket: WebSocket;
  payload: unknown;
  resumeUrl: string;
}): void => {
  const { payload, resumeUrl, socket, state } = args;
  const op = textAt({ value: payload, key: 'op' });
  if (op === '1') {
    const covered = textAt({ value: payload, key: 'd' });
    state.heartbeats.push(covered === null ? null : Number(covered));
    if (state.options.acknowledges) socket.send(JSON.stringify({ op: 11 }));
    return;
  }
  const greeting = greetingOf(payload);
  state.greetings.push(greeting);
  const refusal =
    state.refusals.get(greeting.application) ??
    (greeting.token.includes('revoked') ? 4004 : undefined);
  if (refusal !== undefined) return socket.close(refusal);
  if (greeting.type === 'identify') {
    return identify({ state, socket, greeting, resumeUrl });
  }
  const data = recordAt({ value: payload, key: 'd' });
  const sessionId = textAt({ value: data, key: 'session_id' });
  resume({ state, socket, greeting, sessionId });
};

/** The gateway's sessions, and what a test tells it to say. */
export const discordGateway = (args: {
  sockets: WebSocketServer;
  resumeUrl: () => string;
}) => {
  const state = createState();
  const { closes, greetings, heartbeats, most, opened, options, refusals } =
    state;

  args.sockets.on('connection', (socket) => {
    opened.count += 1;
    if (!options.greets) return;
    const hello = { heartbeat_interval: options.heartbeatMs };
    socket.send(JSON.stringify({ op: 10, d: hello }));
    socket.on('message', (raw) => {
      const payload: unknown = JSON.parse(String(raw));
      hear({ state, socket, payload, resumeUrl: args.resumeUrl() });
    });
  });

  /** The session a bot has now, held by a socket or left to be resumed. */
  const sessionOf = (application: string): Session | undefined => {
    return state.sessions.findLast((session) => {
      return session.application === application && !session.over;
    });
  };

  return {
    greetings,
    heartbeats,
    closes,
    refusals,
    options,
    opened,
    sessionOf,
    mostSocketsAtOnce: () => {
      return most.atOnce;
    },
    greetingsOf: (application: string) => {
      return greetings.filter((greeting) => {
        return greeting.application === application;
      });
    },
    socketOf: (application: string): WebSocket | null => {
      return sessionOf(application)?.socket ?? null;
    },
    /** Says something to a bot, now or once it is there to hear it. */
    say: (application: string, said: Said) => {
      const session = sessionOf(application);
      if (session) return say(session, said);
      const { waiting } = state;
      waiting.set(application, [...(waiting.get(application) ?? []), said]);
    },
  };
};
