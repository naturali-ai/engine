import createDebug from 'debug';

import type { AuthUser } from '../Context';
import { DomainError } from '../errors';
import { outliveCaller } from './callerSignal';
import {
  answererOf,
  answererStarts,
  resolveAnswerer,
  type ResolvedAnswerer,
  type WireAnswerer,
} from './deciderAnswerer';
import {
  type DeciderEscalation,
  parsePersonExpiresIn,
} from './deciderEscalation';
import { parseDecisionInput } from './deciderInput';
import {
  type DeciderQuestions,
  parseDeciderQuestions,
} from './deciderQuestions';
import { deciderQuestionSetAt } from './deciderQuestionSet';
import { deciders } from './deciders';
import { admitDecisionBackend, type DecisionRequest } from './decisionBackends';
import {
  decisionLeaseExpiry,
  evaluateDecision,
  retainsContent,
} from './decisionEvaluation';
import {
  decisionEvaluations,
  enqueueEvaluation,
} from './decisionEvaluationQueue';
import {
  assertQuestionsFitCall,
  type HeldCallColumns,
} from './decisionHeldCall';
import {
  type DecisionOrigin,
  personDecisionOrigin,
  sourceColumnsOf,
} from './decisionOrigin';
import { decisions, mapDecision, type MappedDecision } from './decisionRecord';
import { insertDecision } from './decisionWrites';
import { loggableError } from './loggableError';
import { kickQueue } from './queue';
import { resourceWorkAuthority } from './resourceWork';
import { gateStart } from './startGate';
import type { WorkAuthority } from './workAuthority';

export {
  DECISION_STATUSES,
  decisions,
  mapDecision,
  type MappedDecision,
  type WireProposedAction,
} from './decisionRecord';

const log = createDebug('naturali-engine:decisions');

/**
 * Requesting a decision, for a decider or for questions sent with the
 * request. Everything that can refuse a request runs before the row is
 * written, so a refusal is a `4xx` and never a polled failure. A person's
 * decision is written `pending`; a machine's is evaluated, then settles or,
 * under its decider's `escalation`, waits on a person.
 */

/**
 * What a caller does with a decision a person may answer: `wait` leaves it
 * `pending`; `machine_only` refuses a person answerer and never escalates;
 * `settled_only` also refuses a decider that escalates.
 */
export type PersonAnswers = 'wait' | 'machine_only' | 'settled_only';

/**
 * What a waited-on machine refused as a step of work (`stepRefusal.ts`) comes
 * to, its decision `failed` either way: `raise` throws the refusal, so the work
 * waiting pauses; `record` answers the decision.
 */
export type OnStepRefusal = 'raise' | 'record';

const raiseRefusal = (args: {
  refusal: DomainError | null;
  on: OnStepRefusal;
}): void => {
  if (args.refusal && args.on === 'raise') throw args.refusal;
};

const waitsOnPersonError = (deciderId: string): DomainError => {
  return new DomainError(
    'DECIDER_WAITS_ON_PERSON',
    `Decider '${deciderId}' can leave a decision waiting on a person, which this caller cannot wait for.`,
    { decider_id: deciderId }
  );
};

type DecisionRecord = {
  projectId: number;
  deciderId: string | null;
  deciderVersion: number | null;
  questions: DeciderQuestions | null;
  answerer: WireAnswerer;
  input: unknown;
  metadata?: Record<string, unknown>;
  origin?: DecisionOrigin;
  held?: HeldCallColumns;
};

const rowOf = (args: DecisionRecord) => {
  return {
    projectId: args.projectId,
    deciderId: args.deciderId,
    deciderVersion: args.deciderVersion,
    questions: args.questions,
    answererType: args.answerer.type,
    answererId: args.answerer.id ?? null,
    metadata: args.metadata ?? null,
    ...sourceColumnsOf(args.origin),
    ...args.held,
  };
};

/**
 * Writes a person's decision `pending`; nothing evaluates it. A null
 * `expiresIn` sets no deadline, so it never expires.
 */
const recordForPerson = async (
  args: DecisionRecord & { expiresIn: number | null }
): Promise<MappedDecision> => {
  const decision = await insertDecision({
    values: {
      ...rowOf(args),
      status: 'pending',
      input: args.input,
      expiresAt:
        args.expiresIn === null
          ? null
          : new Date(Date.now() + args.expiresIn * 1000),
    },
  });
  log('recordForPerson: created id=%s', decision.publicId);
  return mapDecision(await decisions.reload(decision));
};

/**
 * Writes the admitted decision, then evaluates it now or leaves it to the
 * queue. The queue stores what it evaluates, so a decision of a zero-retention
 * agent or project is evaluated by this process instead.
 */
const recordAndEvaluate = async (
  args: DecisionRecord & {
    wait: boolean;
    onStepRefusal: OnStepRefusal;
    request: DecisionRequest;
    escalation: DeciderEscalation | null;
  }
): Promise<MappedDecision> => {
  const { request } = args;
  const escalation = args.escalation && {
    when: args.escalation.when,
    expiresIn: args.escalation.expires_in,
    answerer: args.answerer,
  };
  const queued = !args.wait && (await retainsContent(request));
  const decision = await insertDecision({
    values: {
      ...rowOf(args),
      status: 'queued',
      // Kept only where a person may come to answer it.
      input: escalation ? args.input : null,
      escalationExpiresIn: escalation?.expiresIn ?? null,
      // One on the queue is held by its item until it starts.
      leaseExpiresAt: queued ? null : decisionLeaseExpiry(),
    },
    within: async ({ row, transaction }) => {
      if (!queued) return;
      await enqueueEvaluation({
        decisionId: row.publicId,
        request,
        escalation,
        transaction,
      });
    },
  });
  log('recordAndEvaluate: created id=%s queued=%s', decision.publicId, queued);

  const evaluate = () => {
    return evaluateDecision({
      decisionDbId: decision.id as number,
      proposedAction: args.held?.proposedAction ?? null,
      request,
      escalation,
    });
  };
  if (args.wait) {
    raiseRefusal({ refusal: await evaluate(), on: args.onStepRefusal });
    return mapDecision(await decisions.reload(decision));
  }

  // Read before the evaluation starts, whose first write moves the row to
  // `running`: the background answer is the decision as it was admitted.
  const admitted = await mapDecision(await decisions.reload(decision));
  if (queued) {
    kickQueue({ queue: decisionEvaluations });
    return admitted;
  }
  outliveCaller(() => {
    void evaluate().catch((error: unknown) => {
      log(
        'recordAndEvaluate: evaluation failed id=%s %o',
        decision.publicId,
        loggableError(error)
      );
    });
  });
  return admitted;
};

const refuseMachineExpiry = (expiresIn: unknown): void => {
  if (expiresIn === undefined) return;
  throw new DomainError(
    'VALIDATION_FAILED',
    'expires_in sets how long a person has to answer; a machine answerer takes none.'
  );
};

type CreateDecisionArgs = {
  projectIds?: number[];
  deciderId: string;
  input: unknown;
  metadata?: Record<string, unknown>;
  wait: boolean;
  expiresIn?: unknown;
  /**
   * Who asked, held to the decider's `policy_ids` for its backend. Stored with
   * a queued evaluation, until it starts.
   */
  authority: WorkAuthority | null;
  /** The request making the start, checked with its caller context; absent for work. */
  caller: AuthUser | undefined;
  /** Answer under this archived question set rather than the live one. */
  version?: number;
  /**
   * The workload the decision serves, metered on its generation or tool call
   * (`admitDecisionBackend`).
   */
  source: string;
  personAnswers: PersonAnswers;
  onStepRefusal: OnStepRefusal;
  /** The work that waits on the decision. */
  origin?: DecisionOrigin;
  /** The generation whose turn asks it, continued when a person answers. */
  askedBy?: string | null;
  /** The guardrail-held call an approval decider decides; only it asks one. */
  held?: HeldCallColumns;
};

export const createDecision = async (
  args: CreateDecisionArgs
): Promise<MappedDecision> => {
  log('createDecision: deciderId=%s wait=%s', args.deciderId, args.wait);

  const decider = await deciders.getByPublicId({
    projectIds: args.projectIds,
    id: args.deciderId,
  });
  await gateStart({
    type: 'decider',
    id: decider.publicId as string,
    projectId: decider.projectId,
    authority: args.authority,
    caller: args.caller,
  });
  const questionSet = await deciderQuestionSetAt({
    decider,
    version: args.version,
  });
  assertQuestionsFitCall({
    deciderId: decider.publicId as string,
    questions: questionSet.questions,
    held: args.held,
  });
  const answerer = answererOf(decider);
  const record: DecisionRecord = {
    projectId: decider.projectId,
    deciderId: decider.publicId,
    deciderVersion: questionSet.version,
    // A held call's approval reads its question off the row, as every approval does.
    questions: args.held ? questionSet.questions : null,
    answerer,
    input: args.input,
    metadata: args.metadata,
    origin: args.origin,
    held: args.held,
  };

  if (answerer.type === 'person') {
    if (args.personAnswers !== 'wait')
      throw waitsOnPersonError(decider.publicId);
    parseDecisionInput(args.input);
    return recordForPerson({
      ...record,
      origin: await personDecisionOrigin(args),
      expiresIn: parsePersonExpiresIn({
        value: args.expiresIn,
        path: 'expires_in',
      }),
    });
  }
  refuseMachineExpiry(args.expiresIn);
  if (args.personAnswers === 'settled_only' && questionSet.escalation) {
    throw waitsOnPersonError(decider.publicId);
  }

  const request = await admitDecisionBackend({
    projectIds: args.projectIds,
    projectId: decider.projectId,
    agent: decider.agent,
    tool: decider.tool,
    questions: questionSet.questions,
    input: args.input,
    authority: await resourceWorkAuthority({
      carrier: 'deciders',
      id: decider.publicId as string,
      projectId: decider.projectId,
      startedBy: args.authority,
      starts: answererStarts(decider),
    }),
    source: args.source,
  });

  return recordAndEvaluate({
    ...record,
    wait: args.wait,
    onStepRefusal: args.onStepRefusal,
    request,
    escalation: args.personAnswers === 'wait' ? questionSet.escalation : null,
  });
};

/**
 * A decision whose questions come with the request rather than from a
 * decider, answered by the answerer the request names. The questions are
 * stored on the decision, since no version names them.
 */
export const createInlineDecision = async (args: {
  projectId: number;
  answerer: unknown;
  questions: unknown;
  input: unknown;
  metadata?: Record<string, unknown>;
  wait: boolean;
  onStepRefusal: OnStepRefusal;
  expiresIn?: unknown;
  authority: WorkAuthority | null;
  /**
   * The workload the decision serves, metered on its generation or tool call
   * (`admitDecisionBackend`).
   */
  source: string;
  /** The work that waits on the decision. */
  origin?: DecisionOrigin;
  /** The generation whose turn asks it, continued when a person answers. */
  askedBy?: string | null;
  /** The guardrail-held call an approval decider decides; only it asks one. */
  held?: HeldCallColumns;
}): Promise<MappedDecision> => {
  log('createInlineDecision: projectId=%d wait=%s', args.projectId, args.wait);

  const questions = parseDeciderQuestions(args.questions, {
    approval: 'refused',
  });
  const answerer: ResolvedAnswerer = await resolveAnswerer({
    projectId: args.projectId,
    answerer: args.answerer,
  });
  const record: DecisionRecord = {
    projectId: args.projectId,
    deciderId: null,
    deciderVersion: null,
    questions,
    answerer: answererOf(answerer),
    input: args.input,
    metadata: args.metadata,
    origin: args.origin,
  };
  if (answerer.type === 'person') {
    parseDecisionInput(args.input);
    return recordForPerson({
      ...record,
      origin: await personDecisionOrigin(args),
      expiresIn: parsePersonExpiresIn({
        value: args.expiresIn,
        path: 'expires_in',
      }),
    });
  }
  refuseMachineExpiry(args.expiresIn);
  const request = await admitDecisionBackend({
    projectIds: [args.projectId],
    projectId: args.projectId,
    agent: answerer.agent,
    tool: answerer.tool,
    questions,
    input: args.input,
    authority: args.authority,
    source: args.source,
  });

  return recordAndEvaluate({
    ...record,
    wait: args.wait,
    onStepRefusal: args.onStepRefusal,
    request,
    escalation: null,
  });
};

export const getDecision = async (args: {
  projectIds?: number[];
  id: string;
}): Promise<MappedDecision> => {
  log('getDecision: id=%s', args.id);
  return mapDecision(await decisions.getByPublicId(args));
};
