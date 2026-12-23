import { readCappedText } from '@ttoss/egress';
import createDebug from 'debug';

import { recordAt, textAt } from './providerPayload';
import { PROTOCOL_ANSWER_MAX_BYTES } from './requestBounds';

const log = createDebug('naturali-engine:whatsapp');

const DEFAULT_GRAPH_URL = 'https://graph.facebook.com/v25.0';

/** The Graph API, its version included. */
export const graphUrl = (): string => {
  return process.env.WHATSAPP_GRAPH_URL || DEFAULT_GRAPH_URL;
};

export type GraphAnswer = {
  ok: boolean;
  status: number;
  headers: Headers;
  body: Record<string, unknown>;
};

export type GraphRequest = {
  verb: 'GET' | 'POST' | 'DELETE';
  path: string;
  /** Sent as a header, never in the URL, which proxies log; `null` for none. */
  token: string | null;
  query?: Record<string, string>;
  body?: object;
  signal: AbortSignal;
};

const parsed = (raw: string): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(raw);
    return recordAt({ value: { value }, key: 'value' });
  } catch {
    return {};
  }
};

/** The `error` of an answer, its fields null where Meta gave none. */
export const graphError = (answer: Pick<GraphAnswer, 'body'>) => {
  const value = recordAt({ value: answer.body, key: 'error' });
  return {
    code: textAt({ value, key: 'code' }),
    type: textAt({ value, key: 'type' }),
    transient: value.is_transient === true,
  };
};

/** One call to the Graph API. A failure to get an answer is thrown as it is. */
export const callGraph = async (args: GraphRequest): Promise<GraphAnswer> => {
  const { body, path, query, signal, token, verb } = args;
  const url = new URL(`${graphUrl()}${path}`);
  url.search = new URLSearchParams(query).toString();
  const response = await fetch(url, {
    method: verb,
    headers: {
      ...(token !== null && { Authorization: `Bearer ${token}` }),
      ...(body && { 'Content-Type': 'application/json' }),
    },
    body: body && JSON.stringify(body),
    signal,
  });
  const raw = await readCappedText({
    response,
    maxBytes: PROTOCOL_ANSWER_MAX_BYTES,
    refusal: () => {
      return new Error('the Graph API answered more than it may');
    },
    onReadError: () => {
      return new Error('the Graph API’s answer was cut off');
    },
  });
  const answer = {
    ok: response.ok,
    status: response.status,
    headers: response.headers,
    body: parsed(raw),
  };
  log(
    'callGraph: %s %s status=%d code=%s',
    verb,
    path,
    answer.status,
    graphError(answer).code
  );
  return answer;
};

/** Whether Meta decided against the request, and did not merely fail it. */
export const isRefusal = (answer: GraphAnswer): boolean => {
  const { status } = answer;
  return (
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429 &&
    !graphError(answer).transient
  );
};
