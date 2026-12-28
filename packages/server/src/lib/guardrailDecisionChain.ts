import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { readWorkAuthority } from './actorAuthority';
import { DEFAULT_TOOL_APPROVAL_EXPIRES_IN_SECONDS } from './agentToolApproval';
import { approvalAnswerOf } from './approvalQuestion';
import { DECIDER_USAGE_SOURCE } from './deciderQuestions';
import { openApprovalDecision } from './decisionApprovals';
import { type ChainStep, decisionChainOf } from './decisionChain';
import {
  registerDecisionChainAdvancer,
  releaseFromGate,
  settleHeldWork,
} from './decisionHeldWork';
import { type DecisionRow, decisions } from './decisionRecord';
import { createDecision } from './decisions';
import type { CollectedGuardrail } from './guardrailCollection';
import type { GuardrailEvaluationResult } from './guardrailEvaluation';
import { awaitedDecisionId } from './orchestrationDecisionResume';
import { isPlainObject } from './plainObject';
import { stableDigest } from './stableDigest';
import { type WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:guardrails');

/**
 * Asks the decisions a guardrail-held call needs (`decisionChain.ts`). The
 * gate waits inline on each machine's answer, so a call every machine
 * approves runs at once; a person's decision, or a machine's that escalates
 * to one, holds the call, and its settlement asks the steps left.
 */

/** The call a chain decides, frozen onto each decision it opens. */
export type HeldCall = {
  projectId: number;
  source: {
    type: 'generation' | 'orchestration_run';
    id: string;
    node: string | null;
  };
  proposedAction: {
    toolId: string;
    action?: string;
    arguments: Record<string, unknown>;
  };
  reasoning: string | null;
  evidence: object | null;
  predictedImpact: string | null;
  agentId: string | null;
  sessionId: string | null;
  dedupKey: string | null;
};

const ANSWERED_BY_RANK = { machine: 0, person: 1 } as const;

/**
 * One step per distinct `decider_id` among the guardrails that require a
 * decision, the guardrails naming none sharing one: a machine's first, a
 * person's last, the guardrails naming no decider at the very end. Each step
 * waits the shortest `expires_in` among its guardrails. A decider no longer
 * found is asked of a person.
 */
export const planDecisionChain = async (args: {
  projectId: number;
  guardrails: CollectedGuardrail[];
  results: GuardrailEvaluationResult[];
}): Promise<ChainStep[]> => {
  const routing = args.results.flatMap((result) => {
    if (result.outcome !== 'require_decision') return [];
    const guardrail = args.guardrails.find((collected) => {
      return collected.guardrailId === result.guardrailId;
    });
    return guardrail ? [{ guardrail, result }] : [];
  });
  const deciderIds = [
    ...new Set(
      routing.flatMap(({ guardrail }) => {
        return guardrail.deciderId ? [guardrail.deciderId] : [];
      })
    ),
  ];
  const deciders = await db.Decider.findAll({
    where: { publicId: deciderIds, projectId: args.projectId },
    attributes: ['publicId', 'agentId', 'toolId'],
  });
  const answeredByOf = new Map(
    deciders.map((decider) => {
      const machine = decider.agentId !== null || decider.toolId !== null;
      return [decider.publicId, machine ? 'machine' : 'person'] as const;
    })
  );

  const steps = new Map<string, ChainStep>();
  for (const { guardrail, result } of routing) {
    const known = guardrail.deciderId
      ? answeredByOf.get(guardrail.deciderId)
      : undefined;
    const deciderId = known ? guardrail.deciderId : null;
    const expiresIn = guardrail.document.expires_in;
    const window =
      typeof expiresIn === 'number'
        ? expiresIn
        : DEFAULT_TOOL_APPROVAL_EXPIRES_IN_SECONDS;
    const key = deciderId ?? '';
    const step = steps.get(key);
    if (step) {
      step.expiresInSeconds = Math.min(step.expiresInSeconds, window);
      continue;
    }
    steps.set(key, {
      deciderId,
      answeredBy: known ?? 'person',
      expiresInSeconds: window,
      policyVersion: `${result.guardrailId}@${result.version}`,
    });
  }
  return [...steps.values()].sort((a, b) => {
    const rank =
      ANSWERED_BY_RANK[a.answeredBy] - ANSWERED_BY_RANK[b.answeredBy];
    if (rank !== 0) return rank;
    return Number(a.deciderId === null) - Number(b.deciderId === null);
  });
};

/** What a machine decider answers about the held call. */
const inputOf = (call: HeldCall) => {
  return {
    proposed_action: {
      tool_id: call.proposedAction.toolId,
      action: call.proposedAction.action ?? null,
      arguments: call.proposedAction.arguments,
    },
    reasoning: call.reasoning,
    evidence: call.evidence,
    predicted_impact: call.predictedImpact,
  };
};

/** Opens one step's decision, storing the steps after it. */
const openStep = async (args: {
  call: HeldCall;
  step: ChainStep;
  rest: ChainStep[];
  drivenBy: 'gate' | 'settlement';
  authority: WorkAuthority | null;
}): Promise<DecisionRow> => {
  const { call, step } = args;
  const chain = { steps: args.rest, drivenBy: args.drivenBy };
  if (step.deciderId === null) {
    const item = await openApprovalDecision({
      projectId: call.projectId,
      source: call.source,
      proposedAction: call.proposedAction,
      reasoning: call.reasoning,
      evidence: call.evidence,
      predictedImpact: call.predictedImpact,
      expiresInSeconds: step.expiresInSeconds,
      dedupKey: call.dedupKey,
      agentId: call.agentId,
      sessionId: call.sessionId,
      policyVersion: step.policyVersion,
      chain,
    });
    return decisions.getByPublicId({ id: item.id });
  }
  const decision = await createDecision({
    projectIds: [call.projectId],
    deciderId: step.deciderId,
    input: inputOf(call),
    wait: true,
    expiresIn: step.answeredBy === 'person' ? step.expiresInSeconds : undefined,
    authority: args.authority,
    caller: undefined,
    source: DECIDER_USAGE_SOURCE,
    personAnswers: 'wait',
    onStepRefusal: 'record',
    held: {
      proposedAction: call.proposedAction,
      reasoning: call.reasoning,
      evidence: call.evidence,
      predictedImpact: call.predictedImpact,
      policyVersion: step.policyVersion,
      sourceType: call.source.type,
      sourceId: call.source.id,
      sourceNode: call.source.node,
      sourceAgentId: call.agentId,
      sourceSessionId: call.sessionId,
      chain,
    },
  });
  return decisions.getByPublicId({ id: decision.id });
};

export type ChainProgress =
  /** Every step approved; `row` is the last decision, null when none ran. */
  | {
      kind: 'approved';
      row: DecisionRow | null;
      arguments: Record<string, unknown>;
    }
  /** A machine refused, or failed to answer. */
  | { kind: 'stopped'; row: DecisionRow }
  /** A machine escalated to a person; the gate still holds `row`. */
  | { kind: 'escalated'; row: DecisionRow }
  /** The steps a person answers, from the first of them. */
  | { kind: 'person'; steps: ChainStep[]; call: HeldCall };

/**
 * Asks each machine step in turn, waiting on its answer, until a person's
 * step, a refusal, an escalation or the end. An approver's edited arguments
 * are what the next step decides on.
 */
export const askMachineSteps = async (args: {
  call: HeldCall;
  steps: ChainStep[];
  authority: WorkAuthority | null;
}): Promise<ChainProgress> => {
  let { call } = args;
  let last: DecisionRow | null = null;
  for (const [index, step] of args.steps.entries()) {
    if (step.answeredBy === 'person') {
      return { kind: 'person', steps: args.steps.slice(index), call };
    }
    const row = await openStep({
      call,
      step,
      rest: args.steps.slice(index + 1),
      drivenBy: 'gate',
      authority: args.authority,
    });
    log('askMachineSteps: decision=%s status=%s', row.publicId, row.status);
    if (row.status === 'pending') return { kind: 'escalated', row };
    const answer = approvalAnswerOf(row.answers);
    if (row.status !== 'completed' || !answer?.approved) {
      return { kind: 'stopped', row };
    }
    last = row;
    call = {
      ...call,
      proposedAction: {
        ...call.proposedAction,
        arguments: answer.arguments ?? call.proposedAction.arguments,
      },
    };
  }
  return {
    kind: 'approved',
    row: last,
    arguments: call.proposedAction.arguments,
  };
};

/** Opens the first person step; its settlement asks the rest. */
export const openPersonSteps = (args: {
  call: HeldCall;
  steps: ChainStep[];
  authority: WorkAuthority | null;
}): Promise<DecisionRow> => {
  const [step, ...rest] = args.steps;
  return openStep({
    call: args.call,
    step,
    rest,
    drivenBy: 'settlement',
    authority: args.authority,
  });
};

/**
 * Lets a decision the gate held settle the work: its settlement resumes or
 * advances it from now on. Answered before the hand-over, it settles now.
 */
export const handToSettlement = async (
  row: DecisionRow
): Promise<DecisionRow> => {
  const chain = decisionChainOf(row);
  if (chain?.drivenBy === 'gate') {
    await releaseFromGate({
      decisionDbId: row.id as number,
      chain: { ...chain, drivenBy: 'settlement' },
    });
  }
  const current = await decisions.reload(row);
  if (current.status !== 'pending') await settleHeldWork({ row: current });
  return current;
};

/** The arguments an approver settled on, else the frozen proposal. */
const settledArgumentsOf = (row: DecisionRow): Record<string, unknown> => {
  const edited = approvalAnswerOf(row.answers)?.arguments;
  if (edited) return edited;
  const proposed: unknown = row.proposedAction?.arguments;
  return isPlainObject(proposed) ? proposed : {};
};

/** The call a decision holds, with the arguments its approver settled on. */
const heldCallOf = (row: DecisionRow): HeldCall => {
  const action = row.proposedAction;
  return {
    projectId: row.projectId,
    source: {
      type:
        row.sourceType === 'orchestration_run'
          ? 'orchestration_run'
          : 'generation',
      id: row.sourceId ?? '',
      node: row.sourceNode,
    },
    proposedAction: {
      toolId: action?.toolId ?? '',
      ...(action?.action === undefined ? {} : { action: action.action }),
      arguments: settledArgumentsOf(row),
    },
    reasoning: row.reasoning,
    evidence: row.evidence,
    predictedImpact: row.predictedImpact,
    agentId: row.sourceAgentId,
    sessionId: row.sourceSessionId,
    dedupKey: row.dedupKey,
  };
};

/** The authority the held work stores, which its machine deciders run under. */
const heldWorkAuthority = async (
  call: HeldCall
): Promise<WorkAuthority | null> => {
  const where = { publicId: call.source.id };
  const holder =
    call.source.type === 'generation'
      ? await db.Generation.findOne({ where, attributes: ['authority'] })
      : await db.OrchestrationRun.findOne({ where, attributes: ['authority'] });
  return readWorkAuthority(holder?.authority);
};

/** A parked run waits on the chain's current decision, never a settled step. */
const rebindHeldWork = async (args: {
  from: DecisionRow;
  to: DecisionRow;
}): Promise<void> => {
  if (args.to.sourceType !== 'orchestration_run' || !args.to.sourceId) return;
  const run = await db.OrchestrationRun.findOne({
    where: { publicId: args.to.sourceId },
  });
  if (!run || awaitedDecisionId(run) !== args.from.publicId) return;
  run.requiredAction = {
    ...run.requiredAction,
    decisionId: args.to.publicId,
    expiresAt: args.to.expiresAt?.toISOString(),
  };
  await run.save();
};

/** Asks the steps an approved decision leaves, then hands the work on. */
const advanceChain = async (args: { row: DecisionRow }): Promise<void> => {
  const { row } = args;
  const chain = decisionChainOf(row);
  if (!chain) return;
  log('advanceChain: from=%s steps=%d', row.publicId, chain.steps.length);
  const call = heldCallOf(row);
  const authority = await heldWorkAuthority(call);
  const progress = await askMachineSteps({
    call,
    steps: chain.steps,
    authority,
  });
  const next =
    progress.kind === 'person'
      ? await openPersonSteps({ ...progress, authority })
      : progress.row;
  /* istanbul ignore next -- an approved chain with steps left asks one. */
  if (!next) return;
  await rebindHeldWork({ from: row, to: next });
  await handToSettlement(next);
};

/**
 * Whether a held call went on to a later decision that will settle it: an
 * advance interrupted past that point left nothing undone.
 */
export const wasHandedOn = async (row: DecisionRow): Promise<boolean> => {
  const later = await db.Decision.findAll({
    where: {
      id: { [Op.gt]: row.id as number },
      sourceType: row.sourceType,
      sourceId: row.sourceId,
    },
    attributes: ['chain', 'proposedAction'],
  });
  const call = stableDigest(heldCallOf(row).proposedAction);
  return later.some((next) => {
    return (
      decisionChainOf(next)?.drivenBy === 'settlement' &&
      stableDigest(next.proposedAction) === call
    );
  });
};

registerDecisionChainAdvancer(advanceChain);
