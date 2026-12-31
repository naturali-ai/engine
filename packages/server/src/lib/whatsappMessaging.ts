import { readCappedBody } from '@ttoss/egress';

import type { ChannelSurface, ConnectedChannel } from './channelDefinition';
import { postRefused, retryAfterHeaderMs } from './channelPost';
import { listAt, textAt } from './providerPayload';
import { callGraph, graphError, graphUrl, graphWords } from './whatsappGraph';

const POST_TIMEOUT_MS = 30_000;

/** Both steps of a download, the bytes included. */
const DOWNLOAD_TIMEOUT_MS = 45_000;

const tokenOf = (channel: ConnectedChannel): string => {
  return textAt({ value: channel.credentials, key: 'access_token' }) ?? '';
};

export const postMessage: ChannelSurface['post'] = async ({
  channel,
  payload,
}) => {
  const number = textAt({ value: channel.config, key: 'phone_number_id' });
  const answer = await callGraph({
    verb: 'POST',
    path: `/${number}/messages`,
    token: tokenOf(channel),
    body: payload,
    signal: AbortSignal.timeout(POST_TIMEOUT_MS),
  });
  if (!answer.ok) {
    throw postRefused({
      status: answer.status,
      said: graphWords(answer),
      transient: graphError(answer).transient,
      retryAfterMs: retryAfterHeaderMs(answer.headers.get('retry-after')),
    });
  }
  const [sent] = listAt({ value: answer.body, key: 'messages' });
  return { messageId: textAt({ value: sent, key: 'id' }) };
};

/** Where Meta says the media is. The token goes there too, as well protected as to the API. */
const addressOf = (body: Record<string, unknown>): URL => {
  const address = textAt({ value: body, key: 'url' }) ?? '';
  const url = URL.canParse(address) ? new URL(address) : null;
  const allowed = ['https:', new URL(graphUrl()).protocol];
  if (url && allowed.includes(url.protocol)) return url;
  throw new Error('Meta named no address the media can be read from');
};

/** Meta names a short-lived address for the media, which itself takes the token. */
export const downloadMedia: NonNullable<
  ChannelSurface['downloadMedia']
> = async ({ channel, maxBytes, media }) => {
  const token = tokenOf(channel);
  const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const { body, ok, status } = await callGraph({
    verb: 'GET',
    path: `/${encodeURIComponent(media.id)}`,
    token,
    signal,
  });
  if (!ok) throw new Error(`Meta named no media: ${status}`);
  if (Number(textAt({ value: body, key: 'file_size' }) ?? 0) > maxBytes) {
    throw new Error('the media is over the limit');
  }
  const response = await fetch(addressOf(body), {
    headers: { Authorization: `Bearer ${token}` },
    signal,
  });
  if (!response.ok) throw new Error(`Meta kept the media: ${response.status}`);
  const bytes = await readCappedBody({
    response,
    maxBytes,
    onOverflow: () => {
      return new Error('the media is over the limit');
    },
    onReadError: 'rethrow',
  });
  return Buffer.from(bytes);
};
