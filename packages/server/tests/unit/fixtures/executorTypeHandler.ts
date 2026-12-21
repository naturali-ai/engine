/**
 * A deployment's playbook executor type handler on localhost: every question
 * is genuinely serialized and signed, and what it received is the observable.
 * A question outside `PlaybookExecutorResolutionRequest` fails `unregister`.
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { verifyTimestampedWebhookSignature } from '@ttoss/auth-core';
import { signatureHeader } from 'src/lib/hmacSignature';
import { registerPlaybookExecutorTypes } from 'src/lib/playbookExecutorTypes';

import { assertMatchesComponentSchema } from '../openapiContract';

const SECRET = 'executor-type-signing-secret';

/** An address nothing listens on. */
export const DOWN_URL = 'http://127.0.0.1:1/resolve';

export type Asked = { body: Record<string, unknown>; signed: boolean };

export type Reply = { status: number; body: unknown };

export const NOT_FOUND: Reply = {
  status: 404,
  body: { error: { code: 'NOT_FOUND', message: 'No such executor.' } },
};

export type ExecutorTypeHandler = {
  asked: Asked[];
  /** What each id resolves to; an id it does not name answers `NOT_FOUND`. */
  replies: Map<string, Reply>;
  /** Registers `name` at the handler's own URL unless `url` names another. */
  register: (args: { name: string; url?: string }) => void;
  /** Unregisters; throws when a question broke the contract. */
  unregister: () => void;
  close: () => Promise<void>;
};

export const resolvesTo = (agentId: string): Reply => {
  return { status: 200, body: { agent_id: agentId } };
};

type HandlerState = {
  asked: Asked[];
  replies: Map<string, Reply>;
  violations: string[];
};

const contractViolation = (body: unknown): string | null => {
  try {
    assertMatchesComponentSchema({
      schema: 'PlaybookExecutorResolutionRequest',
      value: body,
    });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

const answer = (state: HandlerState) => {
  return createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const header = req.headers[signatureHeader().toLowerCase()];
      const body = JSON.parse(raw);
      const violation = contractViolation(body);
      if (violation) state.violations.push(violation);
      state.asked.push({
        body,
        signed:
          typeof header === 'string' &&
          verifyTimestampedWebhookSignature({
            secret: SECRET,
            payload: raw,
            signature: header,
          }) !== null,
      });
      const reply = state.replies.get(String(body.id)) ?? NOT_FOUND;
      const text = JSON.stringify(reply.body);
      res.writeHead(reply.status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(text),
      });
      res.end(text);
    });
  });
};

export const startExecutorTypeHandler =
  async (): Promise<ExecutorTypeHandler> => {
    const asked: Asked[] = [];
    const replies = new Map<string, Reply>();
    const violations: string[] = [];
    const server = answer({ asked, replies, violations });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;

    return {
      asked,
      replies,
      register: (args) => {
        registerPlaybookExecutorTypes({
          registrations: [
            {
              name: args.name,
              handler: {
                url: args.url ?? `http://127.0.0.1:${port}/resolve`,
                secret: SECRET,
                timeoutMs: 2000,
              },
            },
          ],
        });
      },
      unregister: () => {
        registerPlaybookExecutorTypes({ registrations: [] });
        const broken = violations.splice(0);
        if (broken.length > 0) {
          throw new Error(
            `The runtime asked outside PlaybookExecutorResolutionRequest:\n${broken.join('\n')}`
          );
        }
      },
      close: () => {
        return new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        });
      },
    };
  };
