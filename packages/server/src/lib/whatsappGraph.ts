import { readCappedBody } from '@ttoss/egress';
import createDebug from 'debug';

import { recordAt, textAt } from './providerPayload';
import { providerWords } from './providerRefusal';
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
  /** The credential the call carried, which an error may echo. */
  token: string | null;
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

/**
 * Codes Meta asks to try again on, under whatever HTTP status: downtime, an
 * unknown failure, and the limits of an app, an account, a number and a pair.
 */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  '2',
  '4',
  '80007',
  '130429',
  '131000',
  '131016',
  '131056',
]);

/** The `error` of an answer, its fields null where Meta gave none. */
export const graphError = (answer: Pick<GraphAnswer, 'body'>) => {
  const value = recordAt({ value: answer.body, key: 'error' });
  const code = textAt({ value, key: 'code' });
  return {
    code,
    type: textAt({ value, key: 'type' }),
    transient:
      value.is_transient === true ||
      (code !== null && TRANSIENT_CODES.has(code)),
  };
};

/** Meta's code and words, `details` saying more than the code's title. */
export const graphWords = (answer: Pick<GraphAnswer, 'body' | 'token'>) => {
  const error = recordAt({ value: answer.body, key: 'error' });
  const data = recordAt({ value: error, key: 'error_data' });
  return providerWords({
    code: textAt({ value: error, key: 'code' }),
    message:
      textAt({ value: data, key: 'details' }) ??
      textAt({ value: error, key: 'message' }),
    secret: answer.token ?? '',
  });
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
  const raw = await readCappedBody({
    response,
    maxBytes: PROTOCOL_ANSWER_MAX_BYTES,
    onOverflow: () => {
      return new Error('the Graph API answered more than it may');
    },
    onReadError: 'rethrow',
  });
  const answer = {
    ok: response.ok,
    status: response.status,
    headers: response.headers,
    body: parsed(Buffer.from(raw).toString('utf8')),
    token,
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
