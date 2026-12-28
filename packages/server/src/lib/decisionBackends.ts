import { DomainError } from '../errors';
import { createGeneration } from './agentGeneration';
import type { GenerationResult } from './agentGenerationTypes';
import { resolveGenerationSubject } from './callSubject';
import {
  assertDeciderAgentToolLess,
  type DeciderAgentRow,
} from './deciderAgent';
import { renderDeciderFrame } from './deciderFrame';
import { parseDecisionInput } from './deciderInput';
import {
  compileAnswerSchema,
  type DeciderQuestions,
  type DecisionAnswer,
  toDecisionAnswers,
} from './deciderQuestions';
import {
  answerWithTool,
  assertDeciderToolCallable,
  type DeciderToolRow,
} from './deciderTool';
import { isPlainObject } from './plainObject';
import { assertProjectAcceptsWork } from './projectPause';
import { quotaBreachError } from './quotaBreach';
import { checkGenerationQuota } from './quotaGates';
import { type StoredError, toStoredError } from './storedError';
import type { WorkAuthority } from './workAuthority';

/**
 * The two machine answerers — a tool-less agent over the frame, or a tool
 * over `{ input, questions }` — and the admission each runs before the
 * decision is written, so a refusal is a `4xx`.
 */

/** Who answered: the agent or tool, or for a person the principal that did. */
export type AnsweredBy = {
  type: string;
  id: string;
  acts_for: { type: string; id: string } | null;
};

export type FailedOutcome = { status: 'failed'; error: StoredError };

/** `A` is `CheckedAnswers` once the answers' edits are checked for the write. */
export type DecisionOutcome<A extends DecisionAnswer[] = DecisionAnswer[]> =
  | {
      status: 'completed';
      answers: A;
      generationId: string | null;
      answeredBy: AnsweredBy;
    }
  | FailedOutcome;

const GENERATION_FAILURE: StoredError = {
  code: 'GENERATION_FAILED',
  message: 'The generation failed.',
};

const TOOL_FAILURE: StoredError = {
  code: 'INTERNAL_ERROR',
  message: 'The tool call failed.',
};

/** The backend's own error when it raised one; anything else is opaque. */
export const failedOutcome = (args: {
  error: unknown;
  opaque: StoredError;
}): FailedOutcome => {
  return {
    status: 'failed',
    error: toStoredError({ ...args, label: 'decision' }),
  };
};

/* istanbul ignore next -- a non-streamed generation of a tool-less agent with
   an output schema always completes with an object or throws. */
const answerOf = (
  result: GenerationResult | ReadableStream
): Record<string, unknown> | null => {
  if (result instanceof ReadableStream) return null;
  const object = result.output?.object;
  return isPlainObject(object) ? object : null;
};

const outcomeOf = (args: {
  result: GenerationResult | ReadableStream;
  questions: DeciderQuestions;
  agentPublicId: string;
}): DecisionOutcome => {
  const { result } = args;
  const answer = answerOf(result);
  /* istanbul ignore next -- see `answerOf`. */
  if (answer === null || result instanceof ReadableStream) {
    return { status: 'failed', error: GENERATION_FAILURE };
  }
  return {
    status: 'completed',
    answers: toDecisionAnswers({ questions: args.questions, answer }),
    generationId: result.id,
    answeredBy: { type: 'agent', id: args.agentPublicId, acts_for: null },
  };
};

/** A structured output outside the answer schema is an invalid answer. */
const asAnswerError = (error: unknown): unknown => {
  if (
    error instanceof DomainError &&
    error.code === 'OUTPUT_SCHEMA_VALIDATION_FAILED'
  ) {
    return new DomainError('DECISION_ANSWER_INVALID', error.message);
  }
  return error;
};

/** Runs the agent over the frame; the generation carries the answer. */
const answerWithAgent = async (args: {
  projectIds?: number[];
  source: string;
  agentPublicId: string;
  agentVersion: number;
  questions: DeciderQuestions;
  input: unknown;
  authority: WorkAuthority | null;
  onStart: () => Promise<void>;
}): Promise<DecisionOutcome> => {
  const { text, images } = parseDecisionInput(args.input);
  const frame = renderDeciderFrame({
    questions: args.questions,
    inputText: text,
  });
  const generate = createGeneration({
    projectIds: args.projectIds,
    agentId: args.agentPublicId,
    authority: args.authority,
    messages: [
      {
        role: 'user',
        content:
          images.length === 0
            ? frame
            : [
                { type: 'text', text: frame },
                ...images.map((image) => {
                  return { type: 'image', image };
                }),
              ],
      },
    ],
    stream: false,
    // The version whose tool surface was checked at admission, so an edit
    // landing mid-evaluation cannot hand the generation a tool.
    pinnedAgentVersion: args.agentVersion,
    source: args.source,
    outputSchemaOverride: compileAnswerSchema(args.questions),
    onRecorded: args.onStart,
  });
  const result = await generate.catch((error: unknown) => {
    throw asAnswerError(error);
  });
  return outcomeOf({
    result,
    questions: args.questions,
    agentPublicId: args.agentPublicId,
  });
};

/**
 * An admitted evaluation, as data: the queue stores one it starts, so every
 * worker answers it as the process that admitted it would.
 */
export type DecisionRequest = {
  backend:
    | { type: 'agent'; id: string; version: number }
    | { type: 'tool'; id: string };
  projectIds?: number[];
  projectId: number;
  questions: DeciderQuestions;
  input: unknown;
  authority: WorkAuthority | null;
  /** The workload the decision serves, metered on its generation or tool call. */
  source: string;
};

/** What a failure of the backend is stored as when it raised none of its own. */
export const opaqueFailureOf = (request: DecisionRequest): StoredError => {
  return request.backend.type === 'agent' ? GENERATION_FAILURE : TOOL_FAILURE;
};

/** Asks the backend. `onStart` is awaited right before the call it bills. */
export const answerDecision = async (args: {
  request: DecisionRequest;
  onStart: () => Promise<void>;
}): Promise<DecisionOutcome> => {
  const { onStart, request } = args;
  const { backend } = request;
  if (backend.type === 'agent') {
    return answerWithAgent({
      ...request,
      agentPublicId: backend.id,
      agentVersion: backend.version,
      onStart,
    });
  }
  await onStart();
  return {
    status: 'completed',
    answers: await answerWithTool({ ...request, toolPublicId: backend.id }),
    generationId: null,
    answeredBy: { type: 'tool', id: backend.id, acts_for: null },
  };
};

/**
 * Checks the backend can answer, then returns what asks it. Every check here
 * runs before the decision is written, so a refusal is a `4xx`.
 */
export const admitDecisionBackend = async (args: {
  projectIds?: number[];
  projectId: number;
  agent: DeciderAgentRow | null;
  tool: DeciderToolRow | null;
  questions: DeciderQuestions;
  input: unknown;
  authority: WorkAuthority | null;
  /**
   * The workload the decision serves, metered on its generation or tool call:
   * `DECIDER_USAGE_SOURCE` for a caller's decision, `SCORER_USAGE_SOURCE` for
   * an eval scorer's.
   */
  source: string;
}): Promise<DecisionRequest> => {
  const { agent, tool, ...request } = args;
  parseDecisionInput(args.input);
  if (tool) {
    assertDeciderToolCallable(tool);
    await assertProjectAcceptsWork({ projectId: args.projectId });
    return { ...request, backend: { type: 'tool', id: tool.publicId } };
  }
  /* istanbul ignore next -- a decision names exactly one backend. */
  if (!agent) {
    throw new DomainError('INTERNAL_ERROR', 'Decision has no backend.');
  }
  assertDeciderAgentToolLess(agent);
  await assertProjectAcceptsWork({ projectId: args.projectId });
  const subject = await resolveGenerationSubject({
    agentId: agent.publicId,
    projectIds: args.projectIds,
    authority: args.authority,
  });
  const breach = subject && (await checkGenerationQuota({ subject }));
  if (breach) throw quotaBreachError(breach);
  return {
    ...request,
    backend: { type: 'agent', id: agent.publicId, version: agent.version },
  };
};
