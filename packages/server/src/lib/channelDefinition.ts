import type { ChannelPredicate } from './channelPredicates';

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
export type ChannelTarget = { place: string; thread: string };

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
  dedupeKey: string;
  /** Events sharing one are handled in the order they arrived. */
  orderKey: string;
  raw: object;
};

export type WebhookRequest = {
  method: string;
  headers: Readonly<Record<string, string | undefined>>;
  query: Readonly<Record<string, string | undefined>>;
  /** The bytes as received: a signature covers them, not the parsed body. */
  body: Buffer;
};

export type WebhookOutcome =
  | { type: 'reply'; status: number; body: string }
  | { type: 'events'; routingKey: string; events: readonly RawInbound[] }
  | { type: 'rejected'; status: number };

export type SocketSession = {
  channel: ConnectedChannel;
  resumeState: Record<string, unknown> | null;
  onEvent: (event: RawInbound) => Promise<void>;
  saveResumeState: (state: Record<string, unknown>) => Promise<void>;
  signal: AbortSignal;
};

/**
 * How a kind's messages arrive. A webhook's `receive` only verifies and names
 * its events: it calls no provider and decrypts nothing of the tenant's, so
 * the event is stored before it is acknowledged.
 */
export type ChannelTransport =
  | {
      type: 'webhook';
      /** One URL for the deployment's provider app, or one per channel. */
      url: 'app' | 'channel';
      receive: (request: WebhookRequest) => WebhookOutcome;
    }
  | { type: 'socket'; run: (session: SocketSession) => Promise<void> };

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
        /** Opens a thread under the message it answers. */
        start: (args: {
          channel: ConnectedChannel;
          message: InboundMessage;
          title: string;
        }) => Promise<ChannelTarget>;
      };
  /** The provider requests an answer takes, storable and free of credentials. */
  prepare: (args: { target: ChannelTarget; text: string }) => object[];
  post: (args: {
    channel: ConnectedChannel;
    payload: object;
  }) => Promise<{ messageId: string | null }>;
  downloadMedia?: (args: {
    channel: ConnectedChannel;
    media: InboundMedia;
  }) => Promise<Buffer>;
  react?: (args: {
    channel: ConnectedChannel;
    message: InboundMessage;
    emoji: string;
  }) => Promise<void>;
};

/**
 * Everything one kind of channel is. A kind is one of these and its line in
 * `channelRegistry.ts`; nothing else names a kind.
 */
export type ChannelDefinition = {
  kind: string;
  title: string;
  /** The longest text one message takes; a longer answer is split. */
  textLimit: number;
  formatting: 'markdown' | 'plain' | 'html' | 'mrkdwn' | 'whatsapp';
  surfaces: readonly [ChannelSurface, ...ChannelSurface[]];
  /** What its routes match on, beside the predicates every kind has. */
  predicates: readonly ChannelPredicate[];
  /** What its actions read under `config.<kind>`. */
  configKeys: readonly ChannelConfigKey[];
  transports: readonly [ChannelTransport, ...ChannelTransport[]];
  parse: (raw: object) => InboundMessage | PlaceMoved | null;
  connection: {
    /** Validates the body and acquires the credential. */
    connect: (args: {
      config: Record<string, unknown>;
      credentials: Record<string, unknown>;
    }) => Promise<ChannelConnectionFields>;
    update: (args: {
      channel: ConnectedChannel;
      config: Record<string, unknown> | undefined;
      credentials: Record<string, unknown> | undefined;
    }) => Promise<ChannelConnectionFields>;
    /** What needs the stored channel, such as a webhook calling back into it. */
    provision?: (args: { channel: ConnectedChannel }) => Promise<void>;
    teardown: (args: { channel: ConnectedChannel }) => Promise<void>;
    /** The part of `config` a response shows. */
    toWire: (config: Record<string, unknown>) => Record<string, unknown>;
    /** Whether the channel's own settings deliver a surface; absent, all are. */
    reaches?: (args: {
      config: Record<string, unknown>;
      surface: string;
    }) => boolean;
  };
};
