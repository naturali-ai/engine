import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';

import { DomainError } from 'src/errors';

import { providerAnswer } from './fixtureKinds';
import { KIND_DRIVERS } from './kindDrivers';
import { type ProviderCall, ProviderRefusal } from './providerPayload';

export type ProviderServerRequest = { method: string; payload: object };

/** The kinds that call their provider by URL, each under a path of its own. */
const apis = KIND_DRIVERS.flatMap(({ api, kind }) => {
  return api ? [{ api, prefix: `/${kind}` }] : [];
});

/** What a request asks for, and what the provider then answers it. */
const readRequest = async (args: { req: IncomingMessage; raw: string }) => {
  const { raw, req } = args;
  const { pathname } = new URL(req.url ?? '/', 'http://provider');
  const found = apis.find(({ prefix }) => {
    return pathname.startsWith(`${prefix}/`);
  });
  if (found) {
    return found.api.read({
      method: req.method ?? 'GET',
      path: pathname.slice(found.prefix.length),
      authorization: req.headers.authorization ?? '',
      raw,
    });
  }
  const { method, payload, token } = JSON.parse(raw) as {
    method: string;
    payload: object;
    token: string;
  };
  return {
    method,
    payload,
    answer: () => {
      return { status: 200, body: providerAnswer({ method, token }) };
    },
  };
};

const refusedWith = (error: unknown) => {
  if (error instanceof ProviderRefusal) {
    return { ...error.answer, body: error.answer.body ?? {} };
  }
  const status =
    error instanceof DomainError ? error.meta?.provider_status : undefined;
  return { status: typeof status === 'number' ? status : 500, body: {} };
};

const bodyOf = async (req: IncomingMessage): Promise<string> => {
  let raw = '';
  for await (const chunk of req) raw += String(chunk);
  return raw;
};

/**
 * A provider reached over HTTP, by `httpProvider` or a kind's own client in any
 * process. While it runs, every kind with an API is pointed at it.
 */
export const startProviderServer = async (args: {
  /** Whether the provider takes the request and never answers it. */
  hangs?: (request: ProviderServerRequest) => boolean;
  /** Refuses a request by throwing. */
  take?: (request: ProviderServerRequest) => Promise<void>;
}) => {
  const requests: ProviderServerRequest[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const read = await readRequest({ req, raw: await bodyOf(req) });
      const request = { method: read.method, payload: read.payload };
      requests.push(request);
      if (args.hangs?.(request)) return;
      const refused = await args.take?.(request).then(() => {
        return null;
      }, refusedWith);
      const answer: {
        status: number;
        body: object;
        headers?: Record<string, string>;
      } = refused ?? (await read.answer());
      res.writeHead(answer.status, answer.headers);
      res.end(JSON.stringify(answer.body));
    })().catch((error: unknown) => {
      res.writeHead(500);
      res.end(String(error));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}`;
  const settings = Object.assign(
    {},
    ...apis.map(({ api, prefix }) => {
      return api.env(`${url}${prefix}`);
    })
  ) as Record<string, string>;
  const before = Object.keys(settings).map((name): [string, string?] => {
    return [name, process.env[name]];
  });
  Object.assign(process.env, settings);
  return {
    requests,
    url,
    close: () => {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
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
