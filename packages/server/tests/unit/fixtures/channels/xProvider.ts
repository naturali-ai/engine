import { recordAt, textAt } from './providerPayload';
import { meetBot, type XKey } from './xPeople';

/**
 * X, as its API documents it. Every test file's drivers and server share this
 * one: it holds what bots registered and the people who write them.
 */

export const X_SECRET = '*secret*';

/** What a bot's channel connects with; the bot's user id names every part. */
export const xCredentials = (botId: string) => {
  return {
    bot_token: `xbot-${botId}${X_SECRET}`,
    consumer_key: `xkey-${botId}`,
    consumer_secret: `xconsumer-${botId}${X_SECRET}`,
  };
};

export type XRequest = {
  method: string;
  path: string;
  authorization: string;
  body: Record<string, unknown>;
};

type XAnswer = { status: number; body: object };

const keys = new Map<string, XKey[]>();
const people = new Map<string, ReturnType<typeof meetBot>>();
const webhooks = new Map<string, string>();
const subscriptions = new Map<string, string>();
let sequence = 0;
let checkUrl: ((url: string) => Promise<void>) | null = null;

const next = (): number => {
  sequence += 1;
  return sequence;
};

/** The person's side of their conversation with a bot, opened once. */
const personOf = (args: { botId: string; person: string }) => {
  const name = `${args.botId}:${args.person}`;
  const botKey = keys.get(args.botId)?.at(-1);
  if (!botKey) throw new Error(`bot ${args.botId} registered no key`);
  const known = people.get(name) ?? meetBot({ ...args, botKey });
  people.set(name, known);
  return known;
};

const ok = (body: object): XAnswer => {
  return { status: 200, body };
};

const botOf = ({ authorization }: XRequest): string => {
  return /^Bearer (?:xbot|app)-(\d+)/.exec(authorization)?.[1] ?? '';
};

/** The other member of a conversation named `a-b`. */
const personIn = (args: { request: XRequest; pathId: string }): string => {
  const botId = botOf(args.request);
  return (
    args.pathId.split('-').find((id) => {
      return id !== botId;
    }) ?? ''
  );
};

const answerMe = (request: XRequest): XAnswer => {
  const id = botOf(request);
  return id
    ? ok({ data: { id, username: `bot${id}`, name: 'Bot' } })
    : { status: 401, body: { title: 'Unauthorized' } };
};

const answerToken = (request: XRequest): XAnswer => {
  const pair = Buffer.from(
    request.authorization.replace('Basic ', ''),
    'base64'
  ).toString();
  const [key, secret] = pair.split(':').map(decodeURIComponent);
  const botId = key.replace('xkey-', '').replace('-rotated', '');
  return secret.startsWith(`xconsumer-${botId}`)
    ? ok({ token_type: 'bearer', access_token: `app-${botId}` })
    : { status: 403, body: { errors: [{ message: `bad pair ${secret}` }] } };
};

const answerWebhooks = async (request: XRequest): Promise<XAnswer> => {
  if (request.method === 'GET') {
    const data = [...webhooks].map(([id, url]) => {
      return { id, url };
    });
    return ok(data.length > 0 ? { data } : {});
  }
  const url = String(request.body.url);
  await checkUrl?.(url);
  const id = `wh_${next()}`;
  webhooks.set(id, url);
  return ok({ data: { id, url, valid: true } });
};

const answerSubscriptions = (request: XRequest): XAnswer => {
  const id = `sub_${next()}`;
  subscriptions.set(id, String(request.body.webhook_id));
  return ok({ data: { subscription: { subscription_id: id } } });
};

const answerKeys = async (args: {
  request: XRequest;
  id: string;
}): Promise<XAnswer> => {
  const { id, request } = args;
  if (request.method === 'GET') {
    const person = await people.get(`${botOf(request)}:${id}`);
    const data = person ? [person.key] : keys.get(id);
    return ok(data ? { data } : {});
  }
  const sent = recordAt({ value: request.body, key: 'public_key' });
  const version = String(1_794_500_000_000 + next());
  const key = {
    public_key: String(sent.public_key),
    signing_public_key: String(sent.signing_public_key),
    identity_public_key_signature: String(sent.identity_public_key_signature),
    public_key_version: version,
  };
  keys.set(id, [...(keys.get(id) ?? []), key]);
  return ok({ data: { public_key_version: version } });
};

const answerConversation = async (args: {
  request: XRequest;
  id: string;
}): Promise<XAnswer> => {
  const { id, request } = args;
  if (request.method === 'POST') return { status: 201, body: { data: {} } };
  const person = personIn({ request, pathId: id });
  const known = await people.get(`${botOf(request)}:${person}`);
  return ok({
    meta: { conversation_key_events: known ? [known.keyChange] : [] },
  });
};

const FIXED: Record<string, (request: XRequest) => XAnswer | Promise<XAnswer>> =
  {
    '/2/users/me': answerMe,
    '/oauth2/token': answerToken,
    '/2/webhooks': answerWebhooks,
    '/2/activity/subscriptions': answerSubscriptions,
  };

/** The resource and the id a path names, before the verb it may end in. */
const named = (path: string): { from: string; id: string } => {
  const [, from = '', id = ''] =
    /(users|webhooks|subscriptions|conversations|message_requests)\/([\w-]+)/.exec(
      path
    ) ?? [];
  return { from, id };
};

const answer = (request: XRequest): XAnswer | Promise<XAnswer> => {
  const fixed = FIXED[request.path];
  if (fixed) return fixed(request);
  const { from, id } = named(request.path);
  if (request.method === 'DELETE') {
    (from === 'webhooks' ? webhooks : subscriptions).delete(id);
    return ok({ data: { deleted: true } });
  }
  return from === 'users'
    ? answerKeys({ request, id })
    : answerConversation({ request, id });
};

/** What a test sees of a request: a posted message as its reader sees it. */
const describe = async (request: XRequest): Promise<object> => {
  if (!request.path.endsWith('/messages')) return request.body;
  const { id } = named(request.path);
  const person = personIn({ request, pathId: id });
  const reader = await personOf({ botId: botOf(request), person });
  return { person, text: reader.read(request.body), body: request.body };
};

export const fakeX = {
  keys,
  webhooks,
  subscriptions,
  personOf,
  answer,
  describe,
  /** Runs when a webhook is registered, as X checks its URL. */
  onWebhook: (check: ((url: string) => Promise<void>) | null) => {
    checkUrl = check;
  },
};

/** One name for the requests of every id, such as `DELETE /2/webhooks/{id}`. */
export const xMethodOf = ({ method, path }: XRequest): string => {
  const { id } = named(path);
  const generic =
    id === '' || path in FIXED ? path : path.replace(`/${id}`, '/{id}');
  return `${method} ${generic}`;
};

export const xRequestOf = (args: {
  method: string;
  path: string;
  authorization: string;
  raw: string;
}): XRequest => {
  const { raw, ...request } = args;
  const body: unknown = raw.startsWith('{') ? JSON.parse(raw) : {};
  return { ...request, body: Object(body) };
};

export const textOfPost = (payload: object) => {
  return {
    person: textAt({ value: payload, key: 'person' }) ?? '',
    text: textAt({ value: payload, key: 'text' }) ?? '',
  };
};
