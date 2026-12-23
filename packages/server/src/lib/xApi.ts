import { createHmac, timingSafeEqual } from 'node:crypto';

import { readCappedBody } from '@ttoss/egress';

import { retryAfterHeaderMs } from './channelPost';
import { isPlainObject } from './plainObject';
import { listAt, recordAt, textAt } from './providerPayload';

/**
 * The X API calls an x channel makes. Each takes the credential it needs: the
 * bot's token for chat and subscriptions, the app's bearer for webhooks.
 */

const DEFAULT_API_URL = 'https://api.x.com';

/** The longest X is waited on for one answer. */
const CALL_TIMEOUT_MS = 10_000;

/** Above this, an answer is not one X gives to these calls. */
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;

/** What X says of a refusal, in a response or a log. */
const MAX_DETAIL_LENGTH = 300;

/** The status of an answer X refused a call with, and when it takes another. */
export class XApiError extends Error {
  constructor(
    readonly status: number,
    /** X's own words, without the credential the call carried. */
    readonly detail: string,
    /** When the rate limit's window resets, in milliseconds since the epoch. */
    readonly resetAt: number | null,
    readonly retryAfterMs: number | null
  ) {
    super(`the X API answered ${status}`);
  }
}

type Json = Record<string, unknown>;

/** Bounds every call of one operation together, beside each call's own limit. */
export type XBudget = AbortSignal;

export const xBudget = (ms: number): XBudget => {
  return AbortSignal.timeout(ms);
};

const parsed = (text: string): Json => {
  try {
    const value: unknown = JSON.parse(text);
    return isPlainObject(value) ? value : {};
  } catch {
    return {};
  }
};

/** X answers one item as itself, and several as a list. */
const listIn = (value: unknown, key: string): unknown[] => {
  const one = recordAt({ value, key });
  return Object.keys(one).length > 0 ? [one] : listAt({ value, key });
};

const required = (value: string | null, what: string): string => {
  if (value) return value;
  throw new Error(`the X API answered no ${what}`);
};

const refusalOf = (args: {
  response: Response;
  text: string;
  secret: string;
}): XApiError => {
  const { response, secret, text } = args;
  const body = parsed(text);
  const detail =
    textAt({ value: body, key: 'detail' }) ??
    textAt({ value: listIn(body, 'errors')[0], key: 'message' }) ??
    textAt({ value: body, key: 'title' }) ??
    '';
  const reset =
    response.headers.get('x-user-limit-24hour-reset') ??
    response.headers.get('x-rate-limit-reset');
  return new XApiError(
    response.status,
    detail.replaceAll(secret, '[redacted]').slice(0, MAX_DETAIL_LENGTH),
    reset && Number.isFinite(Number(reset)) ? Number(reset) * 1000 : null,
    retryAfterHeaderMs(response.headers.get('retry-after'))
  );
};

const send = async (args: {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  authorization: string;
  /** The part of `authorization` an answer must not echo. */
  secret: string;
  contentType: string;
  body?: string;
  budget: XBudget;
}): Promise<Json> => {
  const base = process.env.X_API_URL || DEFAULT_API_URL;
  const response = await fetch(`${base.replace(/\/+$/, '')}${args.path}`, {
    method: args.method,
    headers: {
      authorization: args.authorization,
      ...(args.body !== undefined && { 'content-type': args.contentType }),
    },
    body: args.body,
    signal: AbortSignal.any([
      args.budget,
      AbortSignal.timeout(CALL_TIMEOUT_MS),
    ]),
  });
  const answer = await readCappedBody({
    response,
    maxBytes: MAX_ANSWER_BYTES,
    onOverflow: () => {
      return new Error('the X API answered more than it is read for');
    },
    onReadError: 'rethrow',
  });
  const text = Buffer.from(answer).toString('utf8');
  if (!response.ok) {
    throw refusalOf({ response, text, secret: args.secret });
  }
  return parsed(text);
};

type Call = { token: string; budget: XBudget };

const call = (
  args: Call & {
    method: 'GET' | 'POST' | 'DELETE';
    path: string;
    body?: object;
  }
): Promise<Json> => {
  return send({
    ...args,
    authorization: `Bearer ${args.token}`,
    secret: args.token,
    contentType: 'application/json',
    body: args.body && JSON.stringify(args.body),
  });
};

export const getMe = async (
  args: Call
): Promise<{ id: string; username: string | null }> => {
  const { data } = await call({
    ...args,
    method: 'GET',
    path: '/2/users/me',
  });
  return {
    id: required(textAt({ value: data, key: 'id' }), 'user id'),
    username: textAt({ value: data, key: 'username' }),
  };
};

/** The app's own bearer, minted from its consumer key pair. */
export const appBearer = async (args: {
  consumerKey: string;
  consumerSecret: string;
  budget: XBudget;
}): Promise<string> => {
  const pair = [args.consumerKey, args.consumerSecret]
    .map(encodeURIComponent)
    .join(':');
  const answer = await send({
    method: 'POST',
    path: '/oauth2/token',
    authorization: `Basic ${Buffer.from(pair).toString('base64')}`,
    secret: args.consumerSecret,
    contentType: 'application/x-www-form-urlencoded',
    body: 'grant_type=client_credentials',
    budget: args.budget,
  });
  return required(
    textAt({ value: answer, key: 'access_token' }),
    'access token'
  );
};

/** A chat key as X lists it: the key, and its signing key bound to it. */
export type XPublicKey = {
  publicKey: string;
  signingPublicKey: string;
  signature: string;
  version: string;
};

export const getPublicKeys = async (
  args: Call & { userId: string }
): Promise<XPublicKey[]> => {
  const answer = await call({
    ...args,
    method: 'GET',
    path: `/2/users/${encodeURIComponent(args.userId)}/public_keys`,
  });
  return listIn(answer, 'data').map((key) => {
    return {
      publicKey: textAt({ value: key, key: 'public_key' }) ?? '',
      signingPublicKey: textAt({ value: key, key: 'signing_public_key' }) ?? '',
      signature:
        textAt({ value: key, key: 'identity_public_key_signature' }) ?? '',
      version: textAt({ value: key, key: 'public_key_version' }) ?? '',
    };
  });
};

/** Registers a chat key, which X takes a few times a day; its version. */
export const addPublicKey = async (
  args: Call & { userId: string; publicKey: object }
): Promise<string> => {
  const answer = await call({
    ...args,
    method: 'POST',
    path: `/2/users/${encodeURIComponent(args.userId)}/public_keys`,
    body: { public_key: args.publicKey },
  });
  return required(
    textAt({ value: listIn(answer, 'data')[0], key: 'public_key_version' }),
    'key version'
  );
};

export const createWebhook = async (
  args: Call & { url: string }
): Promise<string> => {
  const { data } = await call({
    ...args,
    method: 'POST',
    path: '/2/webhooks',
    body: { url: args.url },
  });
  return required(textAt({ value: data, key: 'id' }), 'webhook id');
};

export const listWebhooks = async (
  args: Call
): Promise<{ id: string; url: string }[]> => {
  const answer = await call({ ...args, method: 'GET', path: '/2/webhooks' });
  return listIn(answer, 'data').flatMap((hook) => {
    const [id, url] = [
      textAt({ value: hook, key: 'id' }),
      textAt({ value: hook, key: 'url' }),
    ];
    return id && url ? [{ id, url }] : [];
  });
};

export const deleteWebhook = async (
  args: Call & { webhookId: string }
): Promise<void> => {
  await call({
    ...args,
    method: 'DELETE',
    path: `/2/webhooks/${encodeURIComponent(args.webhookId)}`,
  });
};

export const createChatSubscription = async (
  args: Call & { webhookId: string; userId: string }
): Promise<string> => {
  const { data } = await call({
    ...args,
    method: 'POST',
    path: '/2/activity/subscriptions',
    body: {
      event_type: 'chat.received',
      filter: { user_id: args.userId },
      webhook_id: args.webhookId,
    },
  });
  const [subscription] = listIn(data, 'subscription');
  return required(
    textAt({ value: subscription, key: 'subscription_id' }),
    'subscription id'
  );
};

export const deleteSubscription = async (
  args: Call & { subscriptionId: string }
): Promise<void> => {
  await call({
    ...args,
    method: 'DELETE',
    path: `/2/activity/subscriptions/${encodeURIComponent(args.subscriptionId)}`,
  });
};

/** Events name a conversation `a:b`; URLs take `a-b`. */
const pathId = (conversationId: string): string => {
  return encodeURIComponent(conversationId.replace(':', '-'));
};

/** The key changes the conversation's latest messages were encrypted under. */
export const getConversationKeyEvents = async (
  args: Call & { conversationId: string }
): Promise<string[]> => {
  const { meta } = await call({
    ...args,
    method: 'GET',
    path: `/2/chat/conversations/${pathId(args.conversationId)}/events?max_results=100`,
  });
  return listIn(meta, 'conversation_key_events').filter(
    (event): event is string => {
      return typeof event === 'string';
    }
  );
};

export const acceptMessageRequest = async (
  args: Call & { conversationId: string }
): Promise<void> => {
  await call({
    ...args,
    method: 'POST',
    path: `/2/chat/message_requests/${pathId(args.conversationId)}/accept`,
    body: {},
  });
};

export const sendChatMessage = async (
  args: Call & { conversationId: string; message: object }
): Promise<void> => {
  await call({
    ...args,
    method: 'POST',
    path: `/2/chat/conversations/${pathId(args.conversationId)}/messages`,
    body: args.message,
  });
};

/** `sha256=<base64 HMAC>`: the answer to X's URL check, and what signs a delivery. */
export const xSignature = (args: {
  consumerSecret: string;
  data: string | Buffer;
}): string => {
  const digest = createHmac('sha256', args.consumerSecret)
    .update(args.data)
    .digest('base64');
  return `sha256=${digest}`;
};

export const isSignedByX = (args: {
  consumerSecret: string;
  body: Buffer;
  header: string | undefined;
}): boolean => {
  const { body, consumerSecret, header } = args;
  if (!header) return false;
  const expected = Buffer.from(xSignature({ consumerSecret, data: body }));
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
};
