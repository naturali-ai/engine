import type { ChannelPredicate } from './channelPredicates';
import type { ProviderWords } from './providerRefusal';

/** What a message becomes: a dialogue, one answer, a fixed text, or nothing. */
export const CHANNEL_ACTIONS = [
  'agent',
  'oneshot',
  'message',
  'silence',
] as const;

export type ChannelActionName = (typeof CHANNEL_ACTIONS)[number];

/** The actions that run an agent, and so name one. */
export const AGENT_ACTIONS: readonly ChannelActionName[] = ['agent', 'oneshot'];

export type ChannelConfigKeySchema =
  | { type: 'boolean' }
  | { type: 'string'; enum?: readonly string[] }
  | { type: 'array'; items: { type: 'string' } };

/** One key of an action's `config`, and the actions that read it. */
export type ChannelConfigKey = {
  name: string;
  schema: ChannelConfigKeySchema;
  actions: readonly ChannelActionName[];
};

/** A connected channel as its kind reads it, credentials decrypted. */
export type ConnectedChannel = {
  id: string;
  config: Record<string, unknown>;
  credentials: Record<string, unknown>;
};

/** What a kind's `connect` and `update` leave to store. */
export type ChannelConnectionFields = {
  /** The provider's name for the account; one channel holds it. */
  routingKey: string;
  transport: ChannelTransport['type'];
  config: Record<string, unknown>;
  credentials: Record<string, unknown>;
  credentialsExpireAt: Date | null;
};

/** Where in the provider a conversation happens; `thread` empty where it has none. */
export type ChannelTarget = {
  place: string;
  thread: string;
  /** Set where the answer is to one message and joins no dialogue. */
  beside?: true;
};

export type InboundMedia = {
  id: string;
  contentType: string;
  filename: string | null;
};

export type InboundMessage = {
  type: 'message';
  surface: string;
  place: string;
  /** `null` in a surface that opens its thread when it answers. */
  thread: string | null;
  messageId: string;
  /**
   * When the person wrote it, in epoch milliseconds, by the provider's clock;
   * `null` only where the provider tells no time.
   */
  sentAt: number | null;
  author: { id: string; displayName: string | null };
  addressedToBot: boolean;
  text: string;
  /** The text of the message this one replies to. */
  quotedText: string | null;
  media: readonly InboundMedia[];
  /** The kind's own facts, which its predicates read. */
  attributes: Record<string, unknown>;
};

/** The provider renamed a place: its address follows. */
export type PlaceMoved = {
  type: 'place_moved';
  surface: string;
  from: string;
  to: string;
};

export type RawInbound = {
  /** The provider's id of the event, the same in every redelivery. */
  dedupeKey: string;
  /**
   * Events sharing one are routed in the order they arrived: every event of
   * one conversation carries the same.
   */
  orderKey: string;
  raw: object;
};

/** A webhook's event, and the account it is for: one request may carry several. */
export type WebhookEvent = RawInbound & { routingKey: string };

/** A message the provider took from `post` and then reports undelivered. */
export type UndeliveredPost = {
  routingKey: string;
  /** The provider's id of the message, as `post` answered it. */
  messageId: string;
  said: ProviderWords;
};

export type WebhookRequest = {
  method: string;
  headers: Readonly<Record<string, string | undefined>>;
  query: Readonly<Record<string, string | undefined>>;
  /** The bytes as received: a signature covers them, not the parsed body. */
  body: Buffer;
};

export type WebhookOutcome =
  | {
      type: 'reply';
      status: number;
      body: string;
      /** Plain text when absent. */
      contentType?: string;
    }
  | {
      type: 'events';
      events: readonly WebhookEvent[];
      undelivered: readonly UndeliveredPost[];
    }
  | { type: 'rejected'; status: number };

/**
 * Why a socket is told to close, as its signal's `reason`. After a `handover`
 * another process goes on from the saved state, so the provider's session stays
 * resumable; after `over` nothing resumes it.
 */
export type SocketStop = 'handover' | 'over';

/** The provider refused the connection, and will until the channel changes. */
export type SocketRefusal = {
  /** Snake case, stable: what a reader tells the refusals of a kind apart by. */
  reason: string;
  message: string;
  /** The provider's own code, if it gave one. */
  providerCode: number | null;
};

/** One held connection: no other process holds the channel's meanwhile. */
export type SocketSession = {
  channel: ConnectedChannel;
  /** What the last holder saved for this same account and settings. */
  resumeState: Record<string, unknown> | null;
  /** Resolves once the event is stored. */
  onEvent: (event: RawInbound) => Promise<void>;
  /** Saves where to resume, once every event handed over before it is stored. */
  saveResumeState: (state: Record<string, unknown>) => Promise<void>;
  /** Aborted with a {@link SocketStop}. */
  signal: AbortSignal;
};

/**
 * How a kind's messages arrive. A webhook's `receive` only verifies and names
 * its events: it calls no provider and reads no message, so the event is
 * stored before it is acknowledged.
 *
 * A kind that drops a person's message unstored, or `parse`s one to `null`,
 * first asks `endsLinkCode` (`channelLinkCode.ts`) of one others can read, and
 * passes that on: linking runs on what reaches the shared flow alone.
 */
export type ChannelTransport =
  | {
      type: 'webhook';
      /** One URL for the deployment's provider app, or one per channel. */
      url: 'app' | 'channel';
      receive: (args: {
        request: WebhookRequest;
        /** The channel a `channel` URL names; `null` on the app's. */
        channel: ConnectedChannel | null;
      }) => WebhookOutcome;
    }
  | {
      type: 'socket';
      /**
       * Holds the connection until the signal aborts, reconnecting by itself.
       * What it throws ends it, and it is opened again from the saved state.
       */
      run: (session: SocketSession) => Promise<SocketRefusal | void>;
    };

/** A source an answer cites: `start` and `end` count code points of its text. */
export type AnswerCitation = {
  start: number;
  end: number;
  sourceName: string;
  page: number | null;
  pageEnd: number | null;
};

/** The message an answer is for; its author is unknown to a later answer. */
export type AnsweredMessage = { messageId: string; authorId: string | null };

export type ChannelSurface = {
  /** Stable, unique within the kind. */
  name: string;
  title: string;
  /** `one`: the address is the person. `many`: it is a place several write in. */
  audience: 'one' | 'many';
  /** How this surface's places are named in an identifier, `<kind>:<prefix>:<place>`. */
  place: { prefix: string; pattern: RegExp };
  conversation:
    | { by: 'place' }
    | {
        by: 'thread';
        /**
         * Opens a thread under the message it answers. Called again for the
         * same message after a crash: it answers the thread already open where
         * the provider can tell.
         */
        start: (args: {
          channel: ConnectedChannel;
          message: InboundMessage;
          title: string;
        }) => Promise<ChannelTarget>;
      };
  /**
   * The provider requests one part of an answer takes, storable and free of
   * credentials: they are stored before the first is posted, and a resend posts
   * the same ones. `target.thread` is empty for an answer beside the message.
   */
  prepare: (args: {
    channel: ConnectedChannel;
    target: ChannelTarget;
    text: string;
    /** Which part of the answer it is; `0` for the first. */
    part: number;
    answers: AnsweredMessage | null;
  }) => object[] | Promise<object[]>;
  /**
   * Sends one request, for the delivery worker alone
   * (`tests/harness/channelDelivery.test.mjs`). A provider that does not take
   * it throws `postRefused` (`channelPost.ts`); anything else thrown is no
   * answer, and is resent.
   */
  post: (args: {
    channel: ConnectedChannel;
    payload: object;
    /** The same in every resend, 24 characters of `[0-9a-f]`: a provider that takes one sends the request once. */
    idempotencyKey: string;
  }) => Promise<{ messageId: string | null }>;
  /**
   * Reads one attachment. It stops at `maxBytes` by itself, before the bytes are
   * in memory.
   */
  downloadMedia?: (args: {
    channel: ConnectedChannel;
    media: InboundMedia;
    maxBytes: number;
  }) => Promise<Buffer>;
  react?: (args: {
    channel: ConnectedChannel;
    message: InboundMessage;
    emoji: string;
  }) => Promise<void>;
};

/**
 * Where a `oneshot`'s outcome goes: a thread, beside the message, or a reaction
 * on it that asserts the run called a tool. `react_or_message` reacts when the
 * agent says nothing.
 */
export type OneshotReply =
  | { mode: 'thread' | 'message' | 'none' }
  | { mode: 'react' | 'react_or_message'; emoji: string };

/** What a kind's own config keys make of a message before anything answers it. */
export type MessageHandling =
  | { type: 'ignore' }
  /** Answers this text beside the message, and runs nothing. */
  | { type: 'reply'; text: string }
  | {
      type: 'answer';
      /** What the agent reads, in place of the message's text. */
      text?: string;
      /**
       * Pinned on every tool call of the turn. It is stored with the message
       * in plain JSON until the turn settles, so a kind puts no credential in it.
       */
      toolContext?: Record<string, string>;
      /** Read by a `oneshot` alone; `thread` when absent. */
      oneshot?: OneshotReply;
    };

/** The markup a provider reads in a text; `channelFormatting.ts` writes each. */
export type ChannelFormatting =
  'markdown' | 'plain' | 'html' | 'mrkdwn' | 'whatsapp_markup';

/**
 * Everything one kind of channel is. A kind is one of these and its line in
 * `channelRegistry.ts`; nothing else names a kind. It states how to verify,
 * parse and post: storing, ordering, retrying and announcing are the shared
 * flow's (`channelInbound.ts`).
 */
export type ChannelDefinition = {
  kind: string;
  title: string;
  /**
   * Whether this deployment holds what the kind needs, such as the secret of
   * its provider app; always when absent. Where it does not, no channel of the
   * kind is connected and no request of the provider is taken.
   */
  isAvailable?: () => boolean;
  /** The longest text one message takes; the shared flow splits a longer answer. */
  textLimit: number;
  /** The answer with its citations, still in markdown; as is when absent. */
  render?: (args: {
    text: string;
    citations: readonly AnswerCitation[];
  }) => string;
  /** What the shared flow turns the answer's markdown into. */
  formatting: ChannelFormatting;
  surfaces: readonly [ChannelSurface, ...ChannelSurface[]];
  /** What its routes match on, beside the predicates every kind has. */
  predicates: readonly ChannelPredicate[];
  /** What its actions read under `config.<kind>`. */
  configKeys: readonly ChannelConfigKey[];
  transports: readonly [ChannelTransport, ...ChannelTransport[]];
  /**
   * Reads a stored event; run by a worker, it may call the provider. A message
   * that names nobody is `addressedToBot: false`; `null` is no message at all.
   */
  parse: (args: {
    channel: ConnectedChannel;
    raw: object;
  }) =>
    | InboundMessage
    | PlaceMoved
    | null
    | Promise<InboundMessage | PlaceMoved | null>;
  /** Reads the action's `config.<kind>` against a message; absent, it is answered as is. */
  handle?: (args: {
    action: Exclude<ChannelActionName, 'silence'>;
    config: Record<string, unknown>;
    message: InboundMessage;
    /** Whether the message is in a thread this channel already answers in. */
    ownsThread: boolean;
  }) => MessageHandling;
  /**
   * A link that opens the person's own conversation with the channel, `text`
   * written and not sent, or `null` where the config names no account to open;
   * `null` for a provider that has no such link.
   */
  composeUrl:
    | ((args: {
        config: Record<string, unknown>;
        text: string;
      }) => string | null)
    | null;
  /**
   * How a contact is named, by its place in a surface of one, to whoever reads
   * of it outside the chat: enough for its owner to know it, never all of it.
   */
  maskContact: (place: string) => string;
  connection: {
    /**
     * Validates the body and acquires the credential. It may run inside a
     * database transaction, so it does not use the database and gives up on a
     * slow provider in seconds.
     */
    connect: (args: {
      config: Record<string, unknown>;
      credentials: Record<string, unknown>;
      /**
       * Refuses an account a channel holds already, by its `routingKey`. The
       * write refuses it in any case: this is for a kind to ask before it
       * spends what the provider takes once.
       */
      assertFree: (routingKey: string) => Promise<void>;
    }) => Promise<ChannelConnectionFields>;
    update: (args: {
      channel: ConnectedChannel;
      config: Record<string, unknown> | undefined;
      credentials: Record<string, unknown> | undefined;
    }) => Promise<ChannelConnectionFields>;
    /** What needs the stored channel, such as a webhook calling back into it. */
    provision?: (args: {
      channel: ConnectedChannel;
      /**
       * Stores the channel's `config` whole. A step that registers something at
       * the provider saves its id before the next, so that `teardown`, which
       * runs when a later one fails, finds it.
       */
      saveConfig: (config: Record<string, unknown>) => Promise<void>;
    }) => Promise<void>;
    teardown: (args: { channel: ConnectedChannel }) => Promise<void>;
    /** The part of `config` a response shows. */
    toWire: (config: Record<string, unknown>) => Record<string, unknown>;
    /** Whether the channel's own settings deliver a surface; `null` where all are. */
    reaches:
      | ((args: {
          config: Record<string, unknown>;
          surface: string;
        }) => boolean)
      | null;
  };
};
