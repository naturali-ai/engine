import createDebug from 'debug';

import { db } from '../db';
import {
  APPROVAL_QUESTION,
  type ApprovalAnswer,
  approvalAnswerOf,
  approvalQuestionOf,
} from './approvalQuestion';
import type { DecisionChain } from './decisionChain';
import { registerDecisionSettledHandler } from './decisionHeldWork';
import { type DecisionRow, decisions } from './decisionRecord';
import { decisionSourceResource } from './decisionSource';
import { insertDecision } from './decisionWrites';
import { loggableError } from './loggableError';
import { isPlainObject } from './plainObject';
import { isUniqueViolation } from './uniqueViolation';

const log = createDebug('naturali-engine:decisions');

/**
 * The decisions the engine opens to wait on an approval: a held tool
 * call (`generation`), a parked `approval` node (`orchestration_run`), a
 * parked `requires_approval` transition (`task`) or a playbook `decision`
 * node (`playbook_case`). Each holds one `approval` question about a frozen
 * proposed action or frozen inputs; its answer or expiry resumes the work
 * through the handler its producer registers.
 */

export const APPROVAL_SOURCE_TYPES = [
  'generation',
  'orchestration_run',
  'task',
  'playbook_case',
] as const;

export type ApprovalSourceType = (typeof APPROVAL_SOURCE_TYPES)[number];

/** The internal shape of a frozen proposal, stored as-is. */
export type ProposedAction = {
  toolId: string;
  action?: string;
  arguments: object;
} | null;

/** What a producer reads off the decision that holds its work. */
export type HeldApproval = {
  id: string;
  projectId: number;
  projectPublicId: string;
  sourceType: ApprovalSourceType;
  sourceId: string;
  /** The proposing generation, for a `generation` source. */
  generationId: string | null;
  /** The parked run and node, for an `orchestration_run` source. */
  orchestrationRunId: string | null;
  nodeId: string | null;
  /** The parked task and transition, for a `task` source. */
  taskId: string | null;
  taskTransition: string | null;
  /** The case, for a `playbook_case` source; `nodeId` names its node. */
  playbookCaseId: string | null;
  agentId: string | null;
  sessionId: string | null;
  proposedAction: ProposedAction;
  taskPayload: Record<string, unknown> | null;
  expiresAt: Date | null;
};

/** The outcome a producer resumes on, the same for every producer. */
export type DecisionOutput = {
  decision: 'approved' | 'rejected' | 'expired';
  decisionId: string;
  resolvedByPrincipalType: string | null;
  resolvedByPrincipalId: string | null;
  editedArgs: object | null;
  reason: string | null;
  result: object | null;
};

export type ApprovalResumeHandler = (args: {
  item: HeldApproval;
  decision: DecisionOutput;
  /** The answerer's `tool_context`, for the execution the answer resumes. */
  toolContext?: Record<string, string>;
}) => Promise<void>;

const resumeHandlers: ApprovalResumeHandler[] = [];

export const registerApprovalResumeHandler = (
  handler: ApprovalResumeHandler
): void => {
  resumeHandlers.push(handler);
};

const isSourceType = (value: unknown): value is ApprovalSourceType => {
  return APPROVAL_SOURCE_TYPES.some((type) => {
    return type === value;
  });
};

/** The approval a decision row holds, or null for any other decision. */
export const heldApprovalOf = (row: DecisionRow): HeldApproval | null => {
  if (!approvalQuestionOf(row.questions)) return null;
  if (!isSourceType(row.sourceType) || !row.sourceId) return null;
  const { sourceType, sourceId } = row;
  const idOf = (type: ApprovalSourceType) => {
    return sourceType === type ? sourceId : null;
  };
  // Every nullable column reads `null` from the database, never `undefined`.
  return {
    id: row.publicId,
    projectId: row.projectId,
    projectPublicId: row.project.publicId,
    sourceType,
    sourceId,
    generationId: idOf('generation'),
    orchestrationRunId: idOf('orchestration_run'),
    nodeId: row.sourceNode,
    taskId: idOf('task'),
    taskTransition: row.sourceTransition,
    playbookCaseId: idOf('playbook_case'),
    agentId: row.sourceAgentId,
    sessionId: row.sourceSessionId,
    proposedAction: row.proposedAction,
    taskPayload: row.taskPayload,
    expiresAt: row.expiresAt,
  };
};

const outcomeOf = (
  answer: ApprovalAnswer | null
): DecisionOutput['decision'] => {
  if (!answer) return 'expired';
  return answer.approved ? 'approved' : 'rejected';
};

// A chained machine decision that failed refuses the call: nothing approved it.
const failureReasonOf = (row: DecisionRow): string | null => {
  if (row.status !== 'failed') return null;
  const error: unknown = row.error;
  return isPlainObject(error) && typeof error.message === 'string'
    ? error.message
    : 'The decision failed.';
};

export const decisionOutputOf = (row: DecisionRow): DecisionOutput => {
  const answer = approvalAnswerOf(row.answers);
  const answeredBy = (row.answeredBy ?? {}) as { type?: string; id?: string };
  const failure = failureReasonOf(row);
  const output: DecisionOutput = {
    decision: row.status === 'expired' ? 'expired' : outcomeOf(answer),
    decisionId: row.publicId,
    resolvedByPrincipalType: answeredBy.type ?? null,
    resolvedByPrincipalId: answeredBy.id ?? null,
    editedArgs: answer?.arguments ?? null,
    reason: answer?.reason ?? null,
    result: null,
  };
  return failure === null
    ? output
    : { ...output, decision: 'rejected', editedArgs: null, reason: failure };
};

/**
 * Resumes the work a settled approval holds. Handlers are isolated: the
 * decision is already settled, so one failing is logged, never thrown into
 * the answer.
 */
registerDecisionSettledHandler(async ({ row, toolContext }) => {
  const item = heldApprovalOf(row);
  if (!item) return;
  const decision = decisionOutputOf(row);
  for (const handler of resumeHandlers) {
    try {
      await handler({ item, decision, toolContext });
    } catch (error) {
      log(
        'resumeApproval: handler failed id=%s %o',
        item.id,
        loggableError(error)
      );
    }
  }
});

export type OpenApprovalArgs = {
  projectId: number;
  source: {
    type: ApprovalSourceType;
    id: string;
    node?: string | null;
    transition?: string | null;
  };
  proposedAction: ProposedAction;
  /** What the answerer decides on when no action is proposed. */
  input?: object | null;
  reasoning?: string | null;
  evidence?: object | null;
  predictedImpact?: string | null;
  /** `null`: the decision waits until answered or cancelled. */
  expiresInSeconds: number | null;
  dedupKey?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  idempotencyKey?: string | null;
  idempotencyDigest?: string | null;
  taskPayload?: Record<string, unknown> | null;
  policyVersion?: string | null;
  /** The approval question's instructions, over the default ones. */
  instructions?: string | null;
  /** The guardrail decisions the held call still needs after this one. */
  chain?: DecisionChain | null;
};

const findPendingByDedupKey = (args: {
  projectId: number;
  dedupKey: string;
}): Promise<DecisionRow | null> => {
  return db.Decision.findOne({
    where: {
      projectId: args.projectId,
      dedupKey: args.dedupKey,
      status: 'pending',
    },
    include: [{ model: db.Project, as: 'project' }],
  }) as Promise<DecisionRow | null>;
};

/** A re-proposal after a rejection links to it, so the answerer sees the recurrence. */
export const previousRejectedId = async (args: {
  projectId: number;
  dedupKey?: string | null;
}): Promise<string | null> => {
  if (!args.dedupKey) return null;
  const rows = await db.Decision.findAll({
    where: {
      projectId: args.projectId,
      dedupKey: args.dedupKey,
      status: 'completed',
    },
    order: [['createdAt', 'DESC']],
    attributes: ['publicId', 'answers'],
  });
  const rejected = rows.find((row) => {
    return approvalAnswerOf(row.answers)?.approved === false;
  });
  return rejected?.publicId ?? null;
};

/** The row an approval opens; an absent field is the column's `null`. */
export const approvalDecisionRow = (args: OpenApprovalArgs) => {
  return {
    projectId: args.projectId,
    questions: [
      args.instructions
        ? { ...APPROVAL_QUESTION, instructions: args.instructions }
        : APPROVAL_QUESTION,
    ],
    status: 'pending',
    answererType: 'person',
    expiresAt:
      args.expiresInSeconds === null
        ? null
        : new Date(Date.now() + args.expiresInSeconds * 1000),
    proposedAction: args.proposedAction,
    input: args.input,
    reasoning: args.reasoning,
    evidence: args.evidence,
    predictedImpact: args.predictedImpact,
    dedupKey: args.dedupKey,
    policyVersion: args.policyVersion,
    sourceType: args.source.type,
    sourceId: args.source.id,
    sourceNode: args.source.node,
    sourceTransition: args.source.transition,
    sourceAgentId: args.agentId,
    sourceSessionId: args.sessionId,
    idempotencyKey: args.idempotencyKey,
    idempotencyDigest: args.idempotencyDigest,
    taskPayload: args.taskPayload,
    chain: args.chain,
  };
};

const heldOrThrow = (row: DecisionRow): HeldApproval => {
  const item = heldApprovalOf(row);
  /* istanbul ignore next -- every row this module writes holds an approval. */
  if (!item) throw new Error(`Decision '${row.publicId}' holds no approval.`);
  return item;
};

/**
 * Opens the decision a producer's work waits on, pending a person's answer
 * until `expiresInSeconds` pass, and fires `decisions.pending`. While a
 * decision with the same `dedupKey` is pending, a re-proposal gets that one.
 */
export const openApprovalDecision = async (
  args: OpenApprovalArgs
): Promise<HeldApproval> => {
  log(
    'openApprovalDecision: projectId=%d source=%s:%s',
    args.projectId,
    args.source.type,
    args.source.id
  );
  if (args.dedupKey) {
    const existing = await findPendingByDedupKey({
      projectId: args.projectId,
      dedupKey: args.dedupKey,
    });
    if (existing) {
      log('openApprovalDecision: dedup hit id=%s', existing.publicId);
      return heldOrThrow(existing);
    }
  }
  let created: InstanceType<(typeof db)['Decision']>;
  try {
    created = await insertDecision({
      values: {
        ...approvalDecisionRow(args),
        previousDecisionId: await previousRejectedId(args),
      },
    });
  } catch (error) {
    // A concurrent proposal won the pending `dedup_key`; answer with it.
    if (args.dedupKey && isUniqueViolation(error)) {
      const winner = await findPendingByDedupKey({
        projectId: args.projectId,
        dedupKey: args.dedupKey,
      });
      if (winner) return heldOrThrow(winner);
    }
    throw error;
  }
  log('openApprovalDecision: created id=%s', created.publicId);
  return heldOrThrow(await decisions.reload(created));
};

/** The action key answering carries, so a policy can grant it by producer. */
export const DECISION_SOURCE_TYPE_KEY = 'deciders:SourceType';

/** The action key naming the SRN of the work a decision holds. */
export const DECISION_SOURCE_KEY = 'deciders:Source';

/** The action key naming the node of that work which opened the decision. */
export const DECISION_SOURCE_NODE_KEY = 'deciders:SourceNode';

/**
 * What a check to answer or cancel a decision carries: the type, SRN and node of
 * the work it holds. What it has none of is empty, which matches as an absent
 * key would yet keeps a `Deny` conditioned on it from holding.
 */
export const decisionActionContext = async (args: {
  id: string;
}): Promise<Record<string, string>> => {
  const row = await db.Decision.findOne({
    where: { publicId: args.id },
    attributes: ['projectId', 'sourceType', 'sourceId', 'sourceNode'],
    include: [{ model: db.Project, as: 'project', attributes: ['publicId'] }],
  });
  if (!row) return {};
  if (!row.sourceType) {
    return {
      [DECISION_SOURCE_TYPE_KEY]: '',
      [DECISION_SOURCE_KEY]: '',
      [DECISION_SOURCE_NODE_KEY]: '',
    };
  }
  const resource = await decisionSourceResource(row);
  return {
    [DECISION_SOURCE_TYPE_KEY]: row.sourceType,
    [DECISION_SOURCE_NODE_KEY]: row.sourceNode ?? '',
    ...(resource ? { [DECISION_SOURCE_KEY]: resource } : {}),
  };
};

/** The run, agent and generation an approval decision holds, for the records that cite them. */
export const approvalOriginOf = async (args: {
  decisionId: string;
}): Promise<{
  orchestrationRunId: string | null;
  agentId: string | null;
  generationId: string | null;
}> => {
  const row = await db.Decision.findOne({
    where: { publicId: args.decisionId },
    attributes: ['sourceType', 'sourceId', 'sourceAgentId'],
  });
  const of = (type: ApprovalSourceType) => {
    return row?.sourceType === type ? row.sourceId : null;
  };
  return {
    orchestrationRunId: of('orchestration_run'),
    agentId: row?.sourceAgentId ?? null,
    generationId: of('generation'),
  };
};
