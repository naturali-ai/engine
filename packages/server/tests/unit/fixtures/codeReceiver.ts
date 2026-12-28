import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { verifyTimestampedWebhookSignature } from '@ttoss/auth-core';
import { signatureHeader } from 'src/lib/hmacSignature';

/** The secret the tests configure the deployment to sign deliveries with. */
export const DELIVERY_SECRET = 'actor-sign-in-code-delivery-test-secret';

type Delivery = {
  raw: string;
  signature: string;
  signed: boolean;
  body: {
    email: string;
    code: string;
    purpose: 'sign_in' | 'link';
    project_id: string;
    expires_at: string;
  };
};

/** What the delivery URL receives when a chat is linked to an account. */
export type LinkNotice = {
  email: string;
  purpose: 'channel_linked';
  project_id: string;
  language: string | null;
  subject: string;
  text: string;
  channel: string;
  contact: string;
  linked_at: string;
};

const isLinkNotice = (body: object): body is LinkNotice => {
  return 'purpose' in body && body.purpose === 'channel_linked';
};

/** Whether `signature` signs `raw` with the deployment's delivery secret. */
export const verifyDelivery = (args: {
  raw: string;
  signature: string;
}): boolean => {
  return (
    verifyTimestampedWebhookSignature({
      payload: args.raw,
      secret: DELIVERY_SECRET,
      signature: args.signature,
    }) !== null
  );
};

/**
 * The operator's delivery endpoint: records each signed POST and answers
 * `state.status`.
 */
export const startCodeReceiver = async () => {
  const state = { status: 200, deliveries: [] as Delivery[] };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const header = req.headers[signatureHeader().toLowerCase()];
      const signature = typeof header === 'string' ? header : '';
      state.deliveries.push({
        raw,
        signature,
        signed: verifyDelivery({ raw, signature }),
        body: JSON.parse(raw),
      });
      res.writeHead(state.status, { 'content-type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/deliver`,
    state,
    lastFor: (email: string): Delivery | undefined => {
      return state.deliveries.findLast((delivery) => {
        return delivery.body.email === email;
      });
    },
    /** The notices of a linked chat, in the order they came. */
    notices: (): Array<{ signed: boolean; body: LinkNotice }> => {
      return state.deliveries.flatMap(({ raw, signed }) => {
        const body: object = JSON.parse(raw);
        return isLinkNotice(body) ? [{ signed, body }] : [];
      });
    },
    close: () => {
      return new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
};

export type CodeReceiver = Awaited<ReturnType<typeof startCodeReceiver>>;
