import { readCappedBody, readCappedText } from '@ttoss/egress';

import { DomainError } from '../errors';
import { postRefused, retryAfterHeaderMs } from './channelPost';
import { parseJson } from './discordPayload';
import { textAt } from './providerPayload';
import { type ProviderWords, providerWords } from './providerRefusal';

/** Discord's REST API, called with a channel's bot token. */

const DEFAULT_API_URL = 'https://discord.com/api/v10';
const TIMEOUT_MS = 15_000;
/** Above any answer the calls here ask for: a server's roles are the largest. */
const ANSWER_MAX_BYTES = 2 * 1024 * 1024;

/** `DISCORD_API_URL` puts a proxy of the deployment's own in front of Discord. */
const apiUrl = (): string => {
  return (process.env.DISCORD_API_URL || DEFAULT_API_URL).replace(/\/+$/, '');
};

export type DiscordAnswer = {
  ok: boolean;
  status: number;
  body: unknown;
  /** What Discord says of a refusal; empty on a success. */
  said: ProviderWords;
  retryAfterMs: number | null;
};

type DiscordRequest = {
  token: string;
  method: 'GET' | 'POST' | 'PUT';
  path: string;
  body?: object;
  timeoutMs?: number;
};

const unreadableAnswer = (): Error => {
  return new Error('Discord’s answer was too long or broke off');
};

/** One call, whatever Discord answers. No answer in time throws. */
export const askDiscord = async (
  args: DiscordRequest
): Promise<DiscordAnswer> => {
  const { body, method, path, token } = args;
  const response = await fetch(`${apiUrl()}${path}`, {
    method,
    headers: {
      Authorization: `Bot ${token}`,
      ...(body && { 'Content-Type': 'application/json' }),
    },
    ...(body && { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(args.timeoutMs ?? TIMEOUT_MS),
  });
  const text = await readCappedText({
    response,
    maxBytes: ANSWER_MAX_BYTES,
    refusal: unreadableAnswer,
    onReadError: unreadableAnswer,
  });
  const answer = parseJson(text);
  return {
    ok: response.ok,
    status: response.status,
    body: answer,
    said: providerWords({
      code: textAt({ value: answer, key: 'code' }),
      message: textAt({ value: answer, key: 'message' }),
      secret: token,
    }),
    retryAfterMs: retryAfterHeaderMs(response.headers.get('retry-after')),
  };
};

/** The failure an answer that is no success stands for. */
export const discordRefusal = (answer: DiscordAnswer) => {
  return postRefused({
    status: answer.status,
    said: answer.said,
    retryAfterMs: answer.retryAfterMs,
  });
};

/** One call whose answer is needed: a refusal throws `postRefused`. */
export const callDiscord = async (args: DiscordRequest): Promise<unknown> => {
  const answer = await askDiscord(args);
  if (!answer.ok) throw discordRefusal(answer);
  return answer.body;
};

/** Attachments are read from Discord's own hosts and nowhere else. */
const CDN_HOSTS: readonly string[] = [
  'cdn.discordapp.com',
  'media.discordapp.net',
];
const DOWNLOAD_TIMEOUT_MS = 60_000;

const unreadable = (message: string): DomainError => {
  return new DomainError('VALIDATION_FAILED', message);
};

/** An attachment's bytes, read no further than `maxBytes`. Its URL is signed. */
export const downloadFromDiscord = async (args: {
  url: string;
  maxBytes: number;
}): Promise<Buffer> => {
  const url = URL.canParse(args.url) ? new URL(args.url) : null;
  if (url?.protocol !== 'https:' || !CDN_HOSTS.includes(url.hostname)) {
    throw unreadable('The attachment is not on one of Discord’s hosts.');
  }
  const response = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw unreadable(`Discord answered ${response.status} for an attachment.`);
  }
  const bytes = await readCappedBody({
    response,
    maxBytes: args.maxBytes,
    onOverflow: () => {
      return unreadable('The attachment is larger than a channel reads.');
    },
    onReadError: 'rethrow',
  });
  return Buffer.from(bytes);
};
