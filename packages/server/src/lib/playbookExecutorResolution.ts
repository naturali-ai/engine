/**
 * Resolves a node's executor to one the runtime starts: a built-in one as it
 * is, a registered type's through its handler, which answers the agent of the
 * project the `id` names, or that it names none. Every authoring check and
 * every start reads the resolved executor, so a registered type is checked
 * and run as the `agent` executor it resolves to.
 */
import { signTimestampedWebhookPayload } from '@ttoss/auth-core';
import { readCappedText } from '@ttoss/egress';
import createDebug from 'debug';

import { DomainError } from '../errors';
import { signatureHeader } from './hmacSignature';
import { isObjectRecord } from './openapiSchemaFields';
import {
  type BuiltinExecutor,
  isBuiltinExecutorType,
  type PlaybookExecutor,
} from './playbookDefinition';
import {
  findPlaybookExecutorType,
  type PlaybookExecutorTypeRegistration,
} from './playbookExecutorTypes';
import { PROTOCOL_ANSWER_MAX_BYTES } from './requestBounds';
import { isTimeoutError } from './timeoutError';

const log = createDebug('naturali-engine:playbookExecutorResolution');

const unavailable = (args: {
  executor: PlaybookExecutor;
  detail: string;
}): DomainError => {
  const { executor, detail } = args;
  return new DomainError(
    'EXECUTOR_RESOLVER_UNAVAILABLE',
    `The handler of executor type '${executor.type}' did not resolve '${executor.id}': ${detail}`,
    { type: executor.type, id: executor.id }
  );
};

/** The `agent_id` of a `PlaybookExecutorResolution`, or `null` when malformed. */
const readAgentId = (raw: string): string | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObjectRecord(parsed)) return null;
  const agentId = parsed.agent_id;
  return typeof agentId === 'string' && agentId !== '' ? agentId : null;
};

const askHandler = async (args: {
  executor: PlaybookExecutor;
  registration: PlaybookExecutorTypeRegistration;
  projectPublicId: string;
}): Promise<string | null> => {
  const { executor, projectPublicId } = args;
  const { handler } = args.registration;
  const payload = JSON.stringify({
    type: executor.type,
    id: executor.id,
    project_id: projectPublicId,
  });
  const unanswered = (failure: { error: unknown }) => {
    return unavailable({
      executor,
      detail: isTimeoutError(failure)
        ? `timed out after ${handler.timeoutMs}ms`
        : 'unreachable',
    });
  };
  let response: Response;
  try {
    response = await fetch(handler.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [signatureHeader()]: signTimestampedWebhookPayload({
          payload,
          secret: handler.secret,
        }),
      },
      body: payload,
      signal: AbortSignal.timeout(handler.timeoutMs),
    });
  } catch (error) {
    throw unanswered({ error });
  }
  const raw = await readCappedText({
    response,
    maxBytes: PROTOCOL_ANSWER_MAX_BYTES,
    refusal: () => {
      return unavailable({ executor, detail: 'answer too large' });
    },
    onReadError: unanswered,
  });
  if (response.status === 404) return null;
  const agentId = response.status === 200 ? readAgentId(raw) : null;
  if (agentId === null) {
    throw unavailable({
      executor,
      detail: `HTTP ${response.status} outside the protocol`,
    });
  }
  return agentId;
};

/**
 * The executor a node's `executor` starts: itself when built in, else the
 * `agent` its type's handler resolves the id to; `null` when the handler
 * resolves none or no registration names the type. Throws
 * `EXECUTOR_RESOLVER_UNAVAILABLE` when the handler does not answer: an
 * unanswered question never resolves.
 */
export const resolveExecutor = async (args: {
  executor: PlaybookExecutor;
  projectPublicId: string;
}): Promise<BuiltinExecutor | null> => {
  const { executor, projectPublicId } = args;
  const { type } = executor;
  if (isBuiltinExecutorType(type)) return { ...executor, type };
  const registration = findPlaybookExecutorType(type);
  if (!registration) {
    log('resolveExecutor: no registration names %s', type);
    return null;
  }
  const agentId = await askHandler({ executor, registration, projectPublicId });
  log('resolveExecutor: %s %s -> %s', type, executor.id, agentId);
  if (agentId === null) return null;
  return {
    type: 'agent',
    id: agentId,
    ...(executor.input && { input: executor.input }),
  };
};
