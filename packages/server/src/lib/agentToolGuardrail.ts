import type { Tool } from 'ai';
import { jsonSchema } from 'ai';
import createDebug from 'debug';

import type { AgentAuthority } from './agentAuthority';
import {
  computeToolCallDedupKey,
  injectApprovalJustificationSchema,
  proposalToolIdOf,
  resolvedActionName,
  stripApprovalJustification,
} from './agentToolApproval';
import { approvalAnswerOf } from './approvalQuestion';
import type { ChainStep } from './decisionChain';
import type { DecisionRow } from './decisionRecord';
import { emitGuardrailTripwireEvent } from './exceptionAutoFile';
import {
  type GenerationProvenance,
  persistGenerationProvenance,
} from './generationProvenance';
import type { CollectedGuardrail } from './guardrailCollection';
import { collectApplicableGuardrails } from './guardrailCollection';
import {
  buildContextSnapshot,
  buildGuardrailRuntimeContext,
  type GuardrailCallIdentity,
  type NaturaliEngineRunContext,
  proposedCall,
  referencedRuntimePaths,
  resolveEffectiveContext,
  runtimeForGuardrail,
} from './guardrailContext';
import {
  askMachineSteps,
  handToSettlement,
  type HeldCall,
  openPersonSteps,
  planDecisionChain,
} from './guardrailDecisionChain';
import {
  type ComposedGuardrailOutcome,
  evaluateGuardrail,
  type GuardrailEvaluationResult,
  type GuardrailOutcome,
  strictestOutcome,
} from './guardrailEvaluation';
import {
  buildEvaluationRecord,
  enactAuditedGuardrailOutcome,
  type GuardrailEvaluationRecord,
} from './guardrailEvaluationRecord';
import { isPlainObject } from './plainObject';
import { markedToolResult } from './toolCallOutcome';
import { toolCallRunsAs } from './toolCallRunsAs';
import { gatePresetsOf, mergePresetParameters } from './toolPresetParameters';
import type { WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:guardrails');

const toIso = (value: unknown): string => {
  return value instanceof Date ? value.toISOString() : String(value);
};

/**
 * The per-generation context the guardrail interceptor needs, built at the
 * generation entry point (where agent / generation / project / session and the
 * caller's `guardrail_context` are all known). `baseGuardrails` are the project-
 * and agent-scope guardrails, collected once; the tool-scope ones are collected
 * per tool in the gate. Threaded into the resolver alongside the approval
 * context, never assembled inside the resolver.
 */
export type ResolverGuardrailContext = {
  // Null on the orchestration tool-node path: a tool node has no agent or
  // generation in scope (it is gated at project + tool scope only). The agent
  // path always sets both.
  agentId: string | null;
  generationId: string | null;
  projectId: number;
  projectPublicId: string;
  sessionId?: string | null;
  authority: WorkAuthority | null;
  /**
   * The agent whose call is gated, so a context tool runs under the authority
   * the call does. Required, so no gate drops the agent by omission.
   */
  agentAuthority: AgentAuthority | undefined;
  callerContext: Record<string, unknown>;
  /**
   * The gated call's server-pinned `tool_context`, whose identity a context
   * tool is called with. Required, so no gate drops the person by omission.
   */
  toolContext: Record<string, string> | undefined;
  orchestrationRunId?: string | null;
  run?: NaturaliEngineRunContext | null;
  baseGuardrails: CollectedGuardrail[];
  /**
   * The turn's tally, which `runtime.generations.*` reads; `null` outside a
   * generation, where those keys are unresolvable.
   */
  provenance: GenerationProvenance | null;
};

/**
 * Builds the resolver guardrail context. Collects the project- and agent-scope
 * guardrails once. Always returns a context (never `undefined`): tool-scope
 * guardrails are discovered per tool, so the gate can't be skipped up front —
 * but the per-tool gate is a cheap passthrough when nothing applies.
 */
export const buildResolverGuardrailContext = async (args: {
  agentId: string;
  generationId: string;
  projectId: number;
  projectPublicId: string;
  projectGuardrailIds?: string[] | null;
  agentGuardrailIds?: string[] | null;
  sessionId?: string | null;
  authority: WorkAuthority | null;
  agentAuthority: AgentAuthority;
  guardrailContext?: Record<string, unknown> | null;
  toolContext: Record<string, string> | undefined;
  orchestrationRunId?: string | null;
  run?: NaturaliEngineRunContext | null;
  provenance: GenerationProvenance;
}): Promise<ResolverGuardrailContext> => {
  const baseGuardrails = await collectApplicableGuardrails({
    projectId: args.projectId,
    projectGuardrailIds: args.projectGuardrailIds,
    agentGuardrailIds: args.agentGuardrailIds,
  });

  return {
    agentId: args.agentId,
    generationId: args.generationId,
    projectId: args.projectId,
    projectPublicId: args.projectPublicId,
    sessionId: args.sessionId ?? null,
    authority: args.authority,
    agentAuthority: args.agentAuthority,
    callerContext: isPlainObject(args.guardrailContext)
      ? args.guardrailContext
      : {},
    toolContext: args.toolContext,
    orchestrationRunId: args.orchestrationRunId ?? null,
    run: args.run ?? null,
    baseGuardrails,
    provenance: args.provenance,
  };
};

// Whether any applying guardrail can require a decision, which is what
// triggers injecting the model-visible justification fields.
const canRequireDecision = (guardrails: CollectedGuardrail[]): boolean => {
  return guardrails.some((guardrail) => {
    const { document } = guardrail;
    if (typeof document.class !== 'string') return true; // expression → unknown
    return document.class === 'require_decision';
  });
};

export type EvaluatedGuardrail = {
  result: GuardrailEvaluationResult;
  record: GuardrailEvaluationRecord;
};

/**
 * Evaluates every applying guardrail against one call, each with its own
 * effective `context.*` (caller context combined with its context tool per
 * `context_mode`) over shared `args.*` and `runtime.*`. Returns the composed
 * (strictest) outcome plus per-guardrail records for the audit trail.
 */
const evaluateAll = async (args: {
  guardrails: CollectedGuardrail[];
  effectiveArgs: Record<string, unknown>;
  identity: GuardrailCallIdentity;
  context: ResolverGuardrailContext;
}): Promise<{
  composed: ComposedGuardrailOutcome;
  evaluated: EvaluatedGuardrail[];
}> => {
  const now = new Date();
  const sharedRuntime = await buildGuardrailRuntimeContext({
    identity: args.identity,
    referencedRuntimePaths: referencedRuntimePaths(args.guardrails),
    now,
  });

  const call = proposedCall({
    identity: args.identity,
    effectiveArgs: args.effectiveArgs,
  });

  const evaluated: EvaluatedGuardrail[] = [];
  for (const guardrail of args.guardrails) {
    const { context: effectiveContext, source } = await resolveEffectiveContext(
      {
        guardrail,
        callerContext: args.context.callerContext,
        call,
        projectId: args.context.projectId,
        authority: args.context.authority,
        agentAuthority: args.context.agentAuthority,
        callToolContext: args.context.toolContext,
      }
    );
    const evaluationContext = {
      args: args.effectiveArgs,
      context: effectiveContext,
      runtime: await runtimeForGuardrail({
        shared: sharedRuntime,
        guardrail,
        identity: args.identity,
        now,
      }),
    };
    const result = evaluateGuardrail({ guardrail, context: evaluationContext });
    const record = buildEvaluationRecord({
      result,
      contextSource: source,
      contextSnapshot: buildContextSnapshot({ guardrail, evaluationContext }),
      toolName: args.identity.toolName,
      action: args.identity.action,
      agentId: args.context.agentId,
      orchestrationRunId: args.context.orchestrationRunId,
      generationId: args.context.generationId,
    });
    evaluated.push({ result, record });
  }

  const outcome = evaluated.reduce<GuardrailOutcome>((acc, entry) => {
    return strictestOutcome(acc, entry.result.outcome);
  }, 'execute');

  return {
    composed: {
      outcome,
      evaluations: evaluated.map((entry) => {
        return entry.result;
      }),
    },
    evaluated,
  };
};

// The guardrail whose outcome matched the composed (strictest) one — its
// version stamps the decision / provenance. First match wins, matching the
// left-to-right (project → agent → tool) collection order.
export const governingResult = (
  evaluated: EvaluatedGuardrail[],
  outcome: GuardrailOutcome
): GuardrailEvaluationResult | undefined => {
  return evaluated.find((entry) => {
    return entry.result.outcome === outcome;
  })?.result;
};

// Justification the model may attach to a proposed call, split off the executed
// arguments and frozen onto the approval decision.
export type Justification = {
  reasoning: string | null;
  evidence: object | null;
  predictedImpact: string | null;
};

/** The tool result of a held call a decider refused, or failed to answer. */
const rejectedResult = (row: DecisionRow): Record<string, unknown> => {
  const answer = approvalAnswerOf(row.answers);
  return {
    status: 'rejected',
    decision_id: row.publicId,
    reason:
      answer?.reason ??
      (row.status === 'failed' ? 'The decider failed to answer.' : null),
  };
};

const pendingResult = (row: DecisionRow): Record<string, unknown> => {
  return {
    status: 'pending_decision',
    decision_id: row.publicId,
    expires_at: toIso(row.expiresAt),
  };
};

/** The call an agent's gate holds, frozen onto each decision it opens. */
const heldCallOfGate = async (args: {
  gate: {
    toolId: string | null;
    toolName: string;
    action: string;
    context: ResolverGuardrailContext;
  };
  effectiveArgs: Record<string, unknown>;
  justification: Justification;
}): Promise<HeldCall> => {
  const { gate } = args;
  const proposalToolId = proposalToolIdOf(gate);
  return {
    projectId: gate.context.projectId,
    // Non-null on the agent path, the only caller of requireDecision.
    source: {
      type: 'generation',
      id: gate.context.generationId ?? '',
      node: null,
    },
    proposedAction: {
      toolId: proposalToolId,
      action: gate.action,
      arguments: args.effectiveArgs,
    },
    reasoning: args.justification.reasoning,
    evidence: args.justification.evidence,
    predictedImpact: args.justification.predictedImpact,
    agentId: gate.context.agentId,
    sessionId: gate.context.sessionId ?? null,
    dedupKey: computeToolCallDedupKey({
      projectId: gate.context.projectId,
      // The coercion keeps the dedup key identical for real agent calls.
      agentId: gate.context.agentId ?? '',
      toolId: proposalToolId,
      action: gate.action,
      arguments: args.effectiveArgs,
      runsAs: await toolCallRunsAs(gate.context.generationId),
    }),
  };
};

/**
 * The `require_decision` branch: asks the call's decisions
 * (`guardrailDecisionChain.ts`) and writes the audit records linked to the
 * last one. Every machine approving runs the call (`arguments`); otherwise
 * the tool result is `rejected` or `pending_decision`.
 */
const requireDecision = async (args: {
  gate: {
    toolId: string | null;
    toolName: string;
    action: string;
    context: ResolverGuardrailContext;
  };
  effectiveArgs: Record<string, unknown>;
  justification: Justification;
  chain: ChainStep[];
  records: GuardrailEvaluationRecord[];
}): Promise<
  { arguments: Record<string, unknown> } | { result: Record<string, unknown> }
> => {
  const { gate } = args;
  // Stored before the decision exists: the continuation it resumes into
  // inherits what this turn had read, and the turn may still be running then.
  if (gate.context.generationId && gate.context.provenance) {
    await persistGenerationProvenance({
      generationId: gate.context.generationId,
      provenance: gate.context.provenance,
    });
  }
  const call = await heldCallOfGate(args);
  const decide = async () => {
    const progress = await askMachineSteps({
      call,
      steps: args.chain,
      authority: gate.context.authority,
    });
    if (progress.kind === 'approved') return progress;
    if (progress.kind === 'stopped') {
      return { row: progress.row, result: rejectedResult(progress.row) };
    }
    const held =
      progress.kind === 'person'
        ? await openPersonSteps({
            ...progress,
            authority: gate.context.authority,
          })
        : await handToSettlement(progress.row);
    return { row: held, result: pendingResult(held) };
  };
  const decided = await enactAuditedGuardrailOutcome({
    projectId: gate.context.projectId,
    toolId: gate.toolId,
    records: args.records,
    enact: decide,
    approvalIdOf: (settled) => {
      return settled.row?.publicId ?? null;
    },
  });
  return 'result' in decided
    ? { result: decided.result }
    : { arguments: decided.arguments };
};

/** The tool result of a call a guardrail stopped, keyed by its outcome. */
export const STOPPED_RESULTS: Record<
  'block' | 'trip',
  { status: 'blocked' | 'tripwire'; reason: string }
> = {
  block: { status: 'blocked', reason: 'Blocked by a guardrail.' },
  trip: {
    status: 'tripwire',
    reason:
      "A guardrail tripwire fired: the call's guard failed and the action was aborted.",
  },
};

/**
 * The outcome of composing every applying guardrail over one proposed call and
 * enacting the strictest. `cleanArgs` is the model args with the
 * justification fields stripped — what actually executes (or is released to a
 * client). `result` is the tool result to surface for a non-`execute` outcome
 * (`require_decision` → `pending_decision`; `block` / `trip` → the refusal
 * object); it is absent when `outcome === 'execute'`.
 */
export type GuardrailGateOutcome = {
  outcome: GuardrailOutcome;
  cleanArgs: Record<string, unknown>;
  result?: Record<string, unknown>;
};

/**
 * The composed outcome of evaluating every applying guardrail over one proposed
 * call, WITHOUT enacting any side effect. This is the pure classify half of the
 * classify → route core: the strictest `outcome`, the stripped `cleanArgs`,
 * the `effectiveArgs` that would execute (presets + clean), the split-off
 * `justification`, and the per-guardrail audit records (not yet persisted).
 * `evaluateAndRoute` (agent path) and the orchestration tool-node gate both
 * start here, then diverge on how they enact a non-`execute` outcome (open an
 * inline decision vs. park the run).
 */
export type GuardrailClassification = {
  outcome: GuardrailOutcome;
  cleanArgs: Record<string, unknown>;
  effectiveArgs: Record<string, unknown>;
  justification: Justification;
  // The decisions a `require_decision` outcome asks (`planDecisionChain`).
  chain: ChainStep[];
  evaluated: EvaluatedGuardrail[];
  records: GuardrailEvaluationRecord[];
};

/**
 * The pure classify step: strip the justification, compose every applying
 * guardrail's outcome over the live context, and return the strictest outcome
 * plus everything a caller needs to enact it. No side effects — the caller
 * decides whether/how to persist audit records and enact a non-`execute`
 * outcome.
 */
export const classifyGuardrailCall = async (args: {
  modelArgs: unknown;
  guardrails: CollectedGuardrail[];
  toolId: string | null;
  toolName: string;
  action: string;
  presetParameters?: Record<string, unknown> | null;
  context: ResolverGuardrailContext;
}): Promise<GuardrailClassification> => {
  const modelArgs = isPlainObject(args.modelArgs) ? args.modelArgs : {};
  const { cleanArgs, reasoning, evidence, predictedImpact } =
    stripApprovalJustification(modelArgs);
  // The arguments the call will actually carry — presets pinned over the
  // model's, exactly as dispatch merges them. A guard that classified the
  // model's discarded value would be gating a call that never happens.
  const effectiveArgs = mergePresetParameters({
    presetParameters: args.presetParameters,
    input: cleanArgs,
  });

  const identity: GuardrailCallIdentity = {
    projectId: args.context.projectId,
    projectPublicId: args.context.projectPublicId,
    agentId: args.context.agentId,
    toolId: args.toolId,
    toolName: args.toolName,
    action: args.action,
    orchestrationRunId: args.context.orchestrationRunId,
    run: args.context.run,
    generation: args.context.provenance?.step() ?? null,
  };

  const { composed, evaluated } = await evaluateAll({
    guardrails: args.guardrails,
    effectiveArgs,
    identity,
    context: args.context,
  });
  const chain =
    composed.outcome === 'require_decision'
      ? await planDecisionChain({
          projectId: args.context.projectId,
          guardrails: args.guardrails,
          results: composed.evaluations,
        })
      : [];
  const { outcome } = composed;
  log(
    'guardrail gate: action=%s outcome=%s guardrails=%d',
    args.action,
    outcome,
    args.guardrails.length
  );
  const records = evaluated.map((entry) => {
    return entry.record;
  });

  return {
    outcome,
    cleanArgs,
    effectiveArgs,
    justification: { reasoning, evidence, predictedImpact },
    chain,
    evaluated,
    records,
  };
};

/**
 * The shared classify → route core: strip the justification, compose every
 * applying guardrail's outcome over the live context, and enact the strictest.
 * Both the server-side `execute` wrapper ({@link buildGuardedExecute}) and the
 * client-tool gate ({@link buildClientToolGate}) run through this — the only
 * difference is what they do with an `execute` outcome (run the tool vs. release
 * the call to the client). Every evaluation is written to the audit trail
 * fire-and-forget, never blocking dispatch.
 */
export const evaluateAndRoute = async (args: {
  modelArgs: unknown;
  guardrails: CollectedGuardrail[];
  toolId: string | null;
  toolName: string;
  action: string;
  presetParameters?: Record<string, unknown> | null;
  context: ResolverGuardrailContext;
}): Promise<GuardrailGateOutcome> => {
  const {
    outcome,
    cleanArgs,
    effectiveArgs,
    justification,
    chain,
    evaluated,
    records,
  } = await classifyGuardrailCall(args);

  if (outcome === 'require_decision') {
    const decided = await requireDecision({
      gate: {
        toolId: args.toolId,
        toolName: args.toolName,
        action: args.action,
        context: args.context,
      },
      effectiveArgs,
      justification,
      chain,
      records,
    });
    return 'result' in decided
      ? { outcome, cleanArgs, result: decided.result }
      : { outcome: 'execute', cleanArgs: decided.arguments };
  }

  return enactAuditedGuardrailOutcome({
    projectId: args.context.projectId,
    toolId: args.toolId,
    records,
    enact: () => {
      if (outcome === 'execute') {
        return { outcome, cleanArgs };
      }
      const tripped =
        outcome === 'trip' ? governingResult(evaluated, outcome) : undefined;
      if (tripped) {
        void emitGuardrailTripwireEvent({
          projectId: args.context.projectId,
          projectPublicId: args.context.projectPublicId,
          guardrail: tripped,
          toolId: args.toolId,
          toolName: args.toolName,
          action: args.action,
          orchestrationRunId: args.context.orchestrationRunId,
          agentId: args.context.agentId,
          generationId: args.context.generationId,
        });
      }
      return { outcome, cleanArgs, result: STOPPED_RESULTS[outcome] };
    },
  });
};

const buildGuardedExecute = (args: {
  originalExecute: NonNullable<Tool['execute']>;
  guardrails: CollectedGuardrail[];
  toolId: string | null;
  toolName: string;
  action: string;
  presetParameters?: Record<string, unknown> | null;
  context: ResolverGuardrailContext;
}): NonNullable<Tool['execute']> => {
  return async (...executeArgs) => {
    const outcome = await evaluateAndRoute({
      modelArgs: executeArgs[0],
      guardrails: args.guardrails,
      toolId: args.toolId,
      toolName: args.toolName,
      action: args.action,
      presetParameters: args.presetParameters,
      context: args.context,
    });

    if (outcome.outcome === 'execute') {
      const [, ...rest] = executeArgs;
      return args.originalExecute(outcome.cleanArgs, ...rest);
    }
    // `result` is always set for non-`execute` outcomes.
    return markedToolResult({
      result: outcome.result ?? STOPPED_RESULTS.block,
      status:
        outcome.outcome === 'require_decision'
          ? outcome.result?.status === 'rejected'
            ? 'rejected'
            : 'pending_decision'
          : STOPPED_RESULTS[outcome.outcome].status,
    });
  };
};

/**
 * The gate a client tool carries to the `requires_action` handoff. Client tools
 * have no server-side `execute`, so they can't be gated by wrapping one; instead
 * the resolver attaches this closure under {@link CLIENT_TOOL_GATE}, and the
 * handoff runs it over each proposed call to decide whether the call is released
 * to the client (`execute`) or held back with a synthesized tool result
 * (`require_decision` / `block` / `trip`). See
 * [guardrails.md — Client Tools].
 */
export type ClientToolGate = (call: {
  input: unknown;
}) => Promise<GuardrailGateOutcome>;

/** Symbol key under which a resolved client tool carries its guardrail gate. */
export const CLIENT_TOOL_GATE: unique symbol = Symbol(
  'naturali-engine.clientToolGate'
);

export type GatedClientTool = Tool & { [CLIENT_TOOL_GATE]?: ClientToolGate };

const buildClientToolGate = (args: {
  guardrails: CollectedGuardrail[];
  toolId: string | null;
  toolName: string;
  action: string;
  presetParameters?: Record<string, unknown> | null;
  context: ResolverGuardrailContext;
}): ClientToolGate => {
  return (call) => {
    return evaluateAndRoute({
      modelArgs: call.input,
      guardrails: args.guardrails,
      toolId: args.toolId,
      toolName: args.toolName,
      action: args.action,
      presetParameters: args.presetParameters,
      context: args.context,
    });
  };
};

/** A binding's own tool-scope guardrails; the project/agent base is the gate's. */
export const collectToolScopedGuardrails = async (args: {
  projectId: number;
  toolGuardrailIds: string[] | null;
}): Promise<CollectedGuardrail[]> => {
  return args.toolGuardrailIds?.length
    ? collectApplicableGuardrails({
        projectId: args.projectId,
        toolGuardrailIds: args.toolGuardrailIds,
      })
    : [];
};

/**
 * Applies the guardrail interceptor to every resolved tool produced by one
 * binding (one for most types; many for `mcp` / `builtin`). A tool is gated only
 * when at least one guardrail applies to it (project/agent base ∪ its own tool
 * scope) — otherwise it passes through untouched, so guardrail interception is
 * zero-overhead for tools nothing gates. Server tools are gated by wrapping
 * their `execute`; client tools (no `execute`) instead carry a
 * {@link CLIENT_TOOL_GATE} closure the `requires_action` handoff runs — they
 * stay execute-less, so they remain client tools downstream.
 */
export const gateResolvedToolsWithGuardrails = (args: {
  tools: Record<string, Tool>;
  toolId: string | null;
  toolType: string;
  toolName: string;
  guardrails: CollectedGuardrail[];
  presetParameters?: Record<string, unknown> | null;
  rawParameters?: Record<string, unknown>;
  context: ResolverGuardrailContext;
}): Record<string, Tool> => {
  const applicable = args.guardrails;
  if (applicable.length === 0) return args.tools;

  // The schema the justification fields are injected into, when this gate can
  // open a decision and the tool owns a local schema to carry them.
  const injectable = canRequireDecision(applicable)
    ? args.rawParameters
    : undefined;
  const gated: Record<string, Tool> = {};

  for (const [key, resolvedTool] of Object.entries(args.tools)) {
    const action = resolvedActionName({
      type: args.toolType,
      toolName: args.toolName,
      key,
    });
    const presetParameters = gatePresetsOf({
      tool: resolvedTool,
      bindingPresets: args.presetParameters,
    });
    // The (optionally justification-injected) base tool, shared by both the
    // server-execute and client-handoff paths.
    const base: Tool = injectable
      ? {
          ...resolvedTool,
          inputSchema: jsonSchema(
            injectApprovalJustificationSchema(injectable)
          ),
        }
      : resolvedTool;

    // Client tool (no server-side `execute`): it can't be gated by wrapping
    // `execute`, so attach the gate the requires_action handoff runs instead.
    // The tool still has no `execute`, so it stays a client tool downstream.
    if (!resolvedTool.execute) {
      const clientTool: GatedClientTool = {
        ...base,
        [CLIENT_TOOL_GATE]: buildClientToolGate({
          guardrails: applicable,
          toolId: args.toolId,
          toolName: args.toolName,
          action,
          presetParameters,
          context: args.context,
        }),
      };
      gated[key] = clientTool;
      continue;
    }

    gated[key] = {
      ...base,
      execute: buildGuardedExecute({
        originalExecute: resolvedTool.execute,
        guardrails: applicable,
        toolId: args.toolId,
        toolName: args.toolName,
        action,
        presetParameters,
        context: args.context,
      }),
    };
  }

  return gated;
};
