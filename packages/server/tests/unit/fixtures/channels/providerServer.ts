import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { providerAnswer } from './fixtureKinds';
import type { ProviderCall } from './providerPayload';

export type ProviderServerRequest = { method: string; payload: object };

/** A provider reached over HTTP, by `httpProvider` in any process. */
export const startProviderServer = async (args: {
  /** Whether the provider takes the request and never answers it. */
  hangs: (request: ProviderServerRequest) => boolean;
}) => {
  const requests: ProviderServerRequest[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += String(chunk);
    });
    req.on('end', () => {
      const { method, payload, token } = JSON.parse(raw) as {
        method: string;
        payload: object;
        token: string;
      };
      requests.push({ method, payload });
      if (args.hangs({ method, payload })) return;
      res.end(JSON.stringify(providerAnswer({ method, token })));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    requests,
    url: `http://127.0.0.1:${port}`,
    close: () => {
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
