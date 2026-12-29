import createDebug from 'debug';

import { db } from '../db';
import type {
  GuardrailClassification,
  ResolverGuardrailContext,
} from './agentToolGuardrail';
import {
  classifyGuardrailCall,
  governingResult,
  STOPPED_RESULTS,
} from './agentToolGuardrail';
import { approvalAnswerOf } from './approvalQuestion';
import { emitGuardrailTripwireEvent } from './exceptionAutoFile';
import type { CollectedGuardrail } from './guardrailCollection';
import { collectApplicableGuardrails } from './guardrailCollection';
import {
  askMachineSteps,
  handToSettlement,
  openPersonSteps,
} from './guardrailDecisionChain';
import { enactAuditedGuardrailOutcome } from './guardrailEvaluationRecord';
import type { NodeExecutionResult } from './orchestrationNodeTypes';
import type { OrchestrationNode } from './orchestrations';
import { toolReferences } from './resourceReferences';
import type { WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:guardrails');

/**
 * The result of gating one `tool` node call:
 * - `execute` — proceed to dispatch the tool with `input`.
 * - `result` — the node is settled by the guardrail without dispatching: a
 *   routable `blocked` / `tripwire` outcome (`block` / `trip`) or a
 *   `requires_action` decision park (`require_decision`). The engine records
 *   it as the node's result.
 */
export type ToolNodeGateResult =
  | {
      kind: 'execute';
      input: Record<string, unknown>;
      // The guardrails that released the call; empty when none applied.
      guardrailIds: string[];
    }
  | { kind: 'result'; result: NodeExecutionResult };

/**
 * Collects the guardrails applying to a `tool` node: **project + tool** scope
 * only (a tool node has no agent in scope). Loads the referenced tool's
 * `guardrailIds` and the run project's `guardrailIds`, then resolves them to
 * documents. Returns the tool name alongside for the evaluation identity.
 */
const collectToolNodeGuardrails = async (args: {
  toolId: string;
  projectId: number;
}): Promise<{
  guardrails: CollectedGuardrail[];
  toolName: string;
  projectPublicId: string;
}> => {
  const [tool, project] = await Promise.all([
    toolReferences.find({
      id: args.toolId,
      projectId: args.projectId,
      reach: 'shares',
    }),
    db.Project.findOne({
      where: { id: args.projectId },
      attributes: ['publicId', 'guardrailIds'],
    }),
  ]);

  const guardrails = await collectApplicableGuardrails({
    projectId: args.projectId,
    projectGuardrailIds: project?.guardrailIds ?? null,
    // A shared tool's own guardrails name guardrails in its owner's project;
    // the run's project governs the call instead.
    toolGuardrailIds:
      tool?.projectId === args.projectId ? tool.guardrailIds : null,
  });

  return {
    guardrails,
    toolName: tool?.name ?? args.toolId,
    projectPublicId: project?.publicId ?? '',
  };
};

// The node's routed edge is the stopped result's status: `blocked` or
// `tripwire`.
const stoppedResult = (args: {
  node: OrchestrationNode;
  outcome: 'block' | 'trip';
}): NodeExecutionResult => {
  const artifact = STOPPED_RESULTS[args.outcome];
  return {
    kind: 'routed',
    nodeId: args.node.id,
    label: artifact.status,
    artifact: { ...artifact },
  };
};

/**
 * Asks a held node call's decisions (`guardrailDecisionChain.ts`): every
 * machine approving runs it; a refusal routes the node `rejected`; a decision
 * left to a person parks the run on it.
 */
const decideToolNode = async (args: {
  classification: GuardrailClassification;
  node: OrchestrationNode;
  toolId: string;
  projectId: number;
  authority: WorkAuthority | null;
  orchestrationRunId: string | null;
}): Promise<ToolNodeGateResult & { decisionId: string | null }> => {
  const { classification, node } = args;
  const progress = await askMachineSteps({
    call: {
      projectId: args.projectId,
      source: {
        type: 'orchestration_run',
        id: args.orchestrationRunId ?? '',
        node: node.id,
      },
      proposedAction: {
        toolId: args.toolId,
        arguments: classification.effectiveArgs,
      },
      reasoning: classification.justification.reasoning,
      evidence: classification.justification.evidence,
      predictedImpact: classification.justification.predictedImpact,
      agentId: null,
      sessionId: null,
      dedupKey: null,
    },
    steps: classification.chain,
    authority: args.authority,
  });
  if (progress.kind === 'approved') {
    return {
      kind: 'execute',
      input: progress.arguments,
      guardrailIds: classification.evaluated.map((entry) => {
        return entry.result.guardrailId;
      }),
      decisionId: progress.row?.publicId ?? null,
    };
  }
  if (progress.kind === 'stopped') {
    const artifact = {
      status: 'rejected',
      decision_id: progress.row.publicId,
      reason: approvalAnswerOf(progress.row.answers)?.reason ?? null,
    };
    return {
      kind: 'result',
      result: { kind: 'routed', nodeId: node.id, label: 'rejected', artifact },
      decisionId: progress.row.publicId,
    };
  }
  const held =
    progress.kind === 'person'
      ? await openPersonSteps({ ...progress, authority: args.authority })
      : await handToSettlement(progress.row);
  return {
    kind: 'result',
    result: {
      kind: 'requires_action',
      type: 'decision',
      nodeId: node.id,
      decisionId: held.publicId,
      expiresAt: held.expiresAt?.toISOString(),
    },
    decisionId: held.publicId,
  };
};

/** The decisions, between their audit intent and result. */
const auditedToolNodeDecision = async (
  args: Parameters<typeof decideToolNode>[0]
): Promise<ToolNodeGateResult> => {
  const { decisionId: _decisionId, ...decided } =
    await enactAuditedGuardrailOutcome({
      projectId: args.projectId,
      toolId: args.toolId,
      records: args.classification.records,
      enact: () => {
        return decideToolNode(args);
      },
      approvalIdOf: (settled) => {
        return settled.decisionId;
      },
    });
  return decided;
};

// Maps a classified outcome to a node result: park on a decision, a routable
// stopped outcome (`block` / `trip` — a trip also emits the event the
// exceptions module turns into a guardrail_tripwire exception), or proceed.
const enactToolNodeOutcome = (args: {
  classification: GuardrailClassification;
  node: OrchestrationNode;
  toolId: string;
  toolName: string;
  projectId: number;
  projectPublicId: string;
  orchestrationRunId: string | null;
}): ToolNodeGateResult => {
  const { outcome, cleanArgs, evaluated } = args.classification;

  if (outcome === 'block' || outcome === 'trip') {
    const tripped =
      outcome === 'trip' ? governingResult(evaluated, outcome) : undefined;
    if (tripped) {
      void emitGuardrailTripwireEvent({
        projectId: args.projectId,
        projectPublicId: args.projectPublicId,
        guardrail: tripped,
        toolId: args.toolId,
        toolName: args.toolName,
        action: args.node.operationId ?? args.toolName,
        orchestrationRunId: args.orchestrationRunId,
        nodeId: args.node.id,
      });
    }
    return {
      kind: 'result',
      result: stoppedResult({ node: args.node, outcome }),
    };
  }

  return {
    kind: 'execute',
    input: cleanArgs,
    guardrailIds: evaluated.map((entry) => {
      return entry.result.guardrailId;
    }),
  };
};

/**
 * Gates one orchestration `tool` node call through the shared guardrail
 * classify core and maps the outcome to a node result. A zero-overhead
 * passthrough (`execute`) when no guardrail applies. Enacts the strictest
 * outcome: `block` / `trip` → a routable `blocked` / `tripwire` node result;
 * `require_decision` → a `requires_action` decision that parks the run;
 * `execute` → proceed with the cleaned args. Audit records are persisted
 * fire-and-forget. The evaluation identity carries `agentId`/`generationId` as
 * `null` — a tool node has no agent in scope.
 */
export const runToolNodeGate = async (args: {
  node: OrchestrationNode;
  inputs: Record<string, unknown>;
  projectId: number;
  authority: WorkAuthority | null;
  /** The actor the run's tool calls serve; null for none of its own. */
  actorId: string | null;
  orchestrationRunId?: string | null;
  nodeAttempt?: number | null;
}): Promise<ToolNodeGateResult> => {
  const toolId = args.node.toolId;
  if (!toolId) return { kind: 'execute', input: args.inputs, guardrailIds: [] };

  const { guardrails, toolName, projectPublicId } =
    await collectToolNodeGuardrails({ toolId, projectId: args.projectId });
  if (guardrails.length === 0) {
    return { kind: 'execute', input: args.inputs, guardrailIds: [] };
  }

  const context: ResolverGuardrailContext = {
    agentId: null,
    generationId: null,
    projectId: args.projectId,
    projectPublicId,
    sessionId: null,
    actorId: args.actorId,
    authority: args.authority,
    callerContext: {},
    orchestrationRunId: args.orchestrationRunId ?? null,
    run: { nodeAttempt: args.nodeAttempt ?? null },
    baseGuardrails: [],
    provenance: null,
  };

  const classification = await classifyGuardrailCall({
    modelArgs: args.inputs,
    guardrails,
    toolId,
    toolName,
    action: args.node.operationId ?? toolName,
    presetParameters: null,
    context,
  });

  log(
    'runToolNodeGate: node=%s tool=%s outcome=%s',
    args.node.id,
    toolId,
    classification.outcome
  );

  const enact = () => {
    return enactToolNodeOutcome({
      classification,
      node: args.node,
      toolId,
      toolName,
      projectId: args.projectId,
      projectPublicId,
      orchestrationRunId: args.orchestrationRunId ?? null,
    });
  };
  if (classification.outcome === 'require_decision') {
    return auditedToolNodeDecision({
      classification,
      node: args.node,
      toolId,
      projectId: args.projectId,
      authority: args.authority,
      orchestrationRunId: args.orchestrationRunId ?? null,
    });
  }
  return enactAuditedGuardrailOutcome({
    projectId: args.projectId,
    toolId,
    records: classification.records,
    enact,
  });
};
