import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';

import { DomainError } from 'src/errors';

import { providerAnswer } from './fixtureKinds';
import { KIND_DRIVERS } from './kindDrivers';
import type { ApiAnswer, ApiRequest, ProviderCall } from './providerPayload';

export type ProviderServerRequest = { method: string; payload: object };

type ServerArgs = {
  /** Whether the provider takes the request and never answers it. */
  hangs?: (request: ProviderServerRequest) => boolean;
  /** Where each request is recorded; a list of its own when absent. */
  requests?: ProviderServerRequest[];
  /** What the provider refuses a method with. */
  refusalOf?: (method: string) => Error | undefined;
  /** What a kind's own API answers, before its default; `none` never does. */
  answer?: (request: ApiRequest) => ApiAnswer | 'none' | undefined;
};

const bodyOf = async (req: IncomingMessage): Promise<string> => {
  let raw = '';
  for await (const chunk of req) raw += String(chunk);
  return raw;
};

const send = (res: ServerResponse, answer: ApiAnswer): void => {
  const { body, headers, status = 200 } = answer;
  res.writeHead(status, headers);
  res.end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

/** The status a refusal stands for, as the provider's own API would give it. */
const refused = (refusal: Error): ApiAnswer => {
  const status =
    refusal instanceof DomainError ? refusal.meta?.provider_status : undefined;
  return {
    status: typeof status === 'number' ? status : 400,
    body: { error: { message: 'refused' } },
  };
};

const apiRequestOf = (args: { req: IncomingMessage; raw: string }) => {
  const url = new URL(args.req.url ?? '/', 'http://provider');
  const [, kind, ...path] = url.pathname.split('/');
  const request: ApiRequest = {
    verb: args.req.method ?? 'GET',
    path: `/${path.join('/')}`,
    query: Object.fromEntries(url.searchParams),
    token: args.req.headers.authorization?.replace(/^Bearer /, '') ?? null,
    body: args.raw.startsWith('{')
      ? (JSON.parse(args.raw) as Record<string, unknown>)
      : {},
  };
  const api = KIND_DRIVERS.find((driver) => {
    return driver.kind === kind;
  })?.api;
  if (!api) throw new Error(`no driver stands in for '${kind}'`);
  return { api, request };
};

/** Connects the kinds that call an API of their own to this server. */
const connectApis = (url: string): (() => void) => {
  const before = { ...process.env };
  const names = KIND_DRIVERS.flatMap(({ api, kind }) => {
    const env = api?.env(`${url}/${kind}`) ?? {};
    Object.assign(process.env, env);
    return Object.keys(env);
  });
  return () => {
    for (const name of names) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  };
};

/**
 * A provider reached over HTTP from any process: by `httpProvider` at `/`, and
 * at `/<kind>` by a kind that calls an API of its own.
 */
export const startProviderServer = async (args: ServerArgs = {}) => {
  const { hangs, refusalOf, requests = [] } = args;
  const apiRequests: ApiRequest[] = [];

  const answerFixture = (raw: string, res: ServerResponse): void => {
    const { method, payload, token } = JSON.parse(raw) as {
      method: string;
      payload: object;
      token: string;
    };
    requests.push({ method, payload });
    if (hangs?.({ method, payload })) return;
    send(res, { body: providerAnswer({ method, token }) });
  };

  const answerApi = async (
    req: IncomingMessage,
    raw: string,
    res: ServerResponse
  ): Promise<void> => {
    const { api, request } = apiRequestOf({ req, raw });
    const recorded = {
      method: api.methodOf(request),
      payload: (await api.payloadOf?.(request)) ?? request.body,
    };
    apiRequests.push(request);
    requests.push(recorded);
    if (hangs?.(recorded)) return;
    const refusal = refusalOf?.(recorded.method);
    if (refusal) return send(res, refused(refusal));
    const answer = args.answer?.(request) ?? (await api.answer(request));
    if (answer !== 'none') send(res, answer);
  };

  const server = createServer((req, res) => {
    void bodyOf(req).then((raw) => {
      if (req.url === '/') return answerFixture(raw, res);
      return answerApi(req, raw, res);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  const disconnect = connectApis(url);
  return {
    requests,
    /** The requests to a kind's own API, whole. */
    apiRequests,
    url,
    close: () => {
      disconnect();
      server.closeAllConnections();
      return new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
};

export const httpProvider = (url: string): ProviderCall => {
  return async (request) => {
    const response = await fetch(url, {
      method: 'POST',
      body: JSON.stringify(request),
    });
    // Parsed here, so the object is of this realm under Jest too.
    const answer: unknown = JSON.parse(await response.text());
    return Object(answer);
  };
};
