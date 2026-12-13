import createDebug from 'debug';

import { db } from '../db';
import type {
  GuardrailClassification,
  ResolverGuardrailContext,
} from './agentToolGuardrail';
import {
  classifyGuardrailCall,
  governingGuardrailVersion,
  governingResult,
  STOPPED_RESULTS,
} from './agentToolGuardrail';
import { emitGuardrailTripwireEvent } from './exceptionAutoFile';
import type { CollectedGuardrail } from './guardrailCollection';
import { collectApplicableGuardrails } from './guardrailCollection';
import type { GuardrailEvaluationRecord } from './guardrailEvaluationRecord';
import { enactAuditedGuardrailOutcome } from './guardrailEvaluationRecord';
import type {
  ApprovalNodeSpec,
  NodeExecutionResult,
} from './orchestrationNodeTypes';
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

const approvalResult = (args: {
  node: OrchestrationNode;
  toolId: string;
  effectiveArgs: Record<string, unknown>;
  reasoning: string | null;
  evidence: object | null;
  predictedImpact: string | null;
  expiresInSeconds: number;
  policyVersion: string | null;
  guardrailEvaluationRecords: GuardrailEvaluationRecord[];
}): NodeExecutionResult => {
  const approvalSpec: ApprovalNodeSpec = {
    toolId: args.toolId,
    arguments: args.effectiveArgs,
    reasoning: args.reasoning,
    evidence: args.evidence,
    predictedImpact: args.predictedImpact,
    expiresInSeconds: args.expiresInSeconds,
    policyVersion: args.policyVersion,
    guardrailEvaluationRecords: args.guardrailEvaluationRecords,
  };
  return {
    kind: 'requires_action',
    type: 'decision',
    nodeId: args.node.id,
    approvalSpec,
  };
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
  const { outcome, cleanArgs, effectiveArgs, justification, evaluated } =
    args.classification;

  if (outcome === 'require_decision') {
    return {
      kind: 'result',
      result: approvalResult({
        node: args.node,
        toolId: args.toolId,
        effectiveArgs,
        reasoning: justification.reasoning,
        evidence: justification.evidence,
        predictedImpact: justification.predictedImpact,
        expiresInSeconds: args.classification.approvalExpiresInSeconds,
        policyVersion: governingGuardrailVersion({ evaluated, outcome }),
        guardrailEvaluationRecords: args.classification.records,
      }),
    };
  }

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
  // A `require_decision` outcome takes effect when the run settles and opens
  // its decision, so its records ride on the approval spec and are audited
  // there.
  if (classification.outcome === 'require_decision') return enact();
  return enactAuditedGuardrailOutcome({
    projectId: args.projectId,
    toolId,
    records: classification.records,
    enact,
  });
};
