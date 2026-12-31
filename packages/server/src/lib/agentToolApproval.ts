import { isPlainObject } from './plainObject';
import { stableDigest } from './stableDigest';
import type { ToolCallRunsAs } from './toolCallRunsAs';

// Used solely by the guardrail interceptor when a `require_decision` guardrail files an
// approval — guardrails are the single tool-call gating mechanism.

// Absent an `expires_in` on the caller, a tool-call approval defaults to a 24h
// window — the same default the `approval` orchestration node uses, so both
// producers behave identically.
export const DEFAULT_TOOL_APPROVAL_EXPIRES_IN_SECONDS = 24 * 60 * 60;

const REASONING_GUIDANCE =
  'This action requires human approval before it executes. Explain why it is warranted.';

// ── Justification fields ────────────────────────────────────────────────────

/**
 * Splits the model-supplied arguments into the arguments actually executed
 * (justification fields removed) and the frozen justification the approver
 * sees. Supplied values of the wrong type degrade to `null` rather than
 * throwing — a stray non-string reasoning must never break tool dispatch.
 */
export const stripApprovalJustification = (
  modelArgs: Record<string, unknown>
): {
  cleanArgs: Record<string, unknown>;
  reasoning: string | null;
  evidence: object | null;
  predictedImpact: string | null;
} => {
  const {
    approval_reasoning: reasoning,
    approval_evidence: evidence,
    approval_predicted_impact: predictedImpact,
    ...cleanArgs
  } = modelArgs;
  return {
    cleanArgs,
    reasoning: typeof reasoning === 'string' ? reasoning : null,
    evidence: isPlainObject(evidence) ? evidence : null,
    predictedImpact:
      typeof predictedImpact === 'string' ? predictedImpact : null,
  };
};

/**
 * Adds the three optional justification fields to a tool's model-visible
 * parameters schema, the additive mirror of the `preset_parameters` surgery
 * that strips fields (approvals module docs). The fields stay optional — never
 * added to `required` — so a guarded call without justification still
 * validates.
 */
export const injectApprovalJustificationSchema = (
  schema: Record<string, unknown>
): Record<string, unknown> => {
  const properties = isPlainObject(schema.properties) ? schema.properties : {};
  return {
    ...schema,
    type: 'object',
    properties: {
      ...properties,
      approval_reasoning: {
        type: 'string',
        description: `${REASONING_GUIDANCE} Provide the reasoning for this action.`,
      },
      approval_evidence: {
        type: 'object',
        additionalProperties: true,
        description: 'Structured supporting evidence for the proposed action.',
      },
      approval_predicted_impact: {
        type: 'string',
        description: 'The expected effect of executing this action.',
      },
    },
  };
};

// ── Resolved action name ──────────────────────────────────────────────────────

/**
 * The resolved action name frozen onto the item for resolution-time execution.
 * For `builtin` tools each action resolves to a `<toolName>_<action>` entry, so the
 * action is recovered by stripping the tool-name prefix; for `mcp` the entry key
 * already *is* the action; for every other type the key is the tool's own name.
 */
export const resolvedActionName = (args: {
  type: string;
  toolName: string;
  key: string;
}): string => {
  const prefix = `${args.toolName}_`;
  if (args.type === 'builtin' && args.key.startsWith(prefix)) {
    return args.key.slice(prefix.length);
  }
  return args.key;
};

const INLINE_PROPOSAL_PREFIX = 'inline:';

/**
 * The `tool_id` a call of a binding is proposed under: its row's id, or for an
 * inline (unpersisted) tool a marker, which keeps the dedup key and item
 * formed while telling resolution there is nothing to execute.
 */
export const proposalToolIdOf = (args: {
  toolId: string | null;
  toolName: string;
}): string => {
  return args.toolId ?? `${INLINE_PROPOSAL_PREFIX}${args.toolName}`;
};

export const isInlineProposal = (toolId: string): boolean => {
  return toolId.startsWith(INLINE_PROPOSAL_PREFIX);
};

/** The `tool_id` prefix of a proposal from a native tool, one with no row. */
export const NATIVE_PROPOSAL_PREFIX = 'native:';

export const isNativeProposal = (toolId: string): boolean => {
  return toolId.startsWith(NATIVE_PROPOSAL_PREFIX);
};

/**
 * The name a call was proposed under, read back from its frozen proposal: the
 * inverse of `resolvedActionName` and `proposalToolIdOf`. `tool` is its row's.
 */
export const proposedCallName = (args: {
  proposal: { toolId: string; action?: string };
  tool: { name: string; type: string } | null;
}): string => {
  const { proposal, tool } = args;
  for (const prefix of [INLINE_PROPOSAL_PREFIX, NATIVE_PROPOSAL_PREFIX]) {
    if (proposal.toolId.startsWith(prefix)) {
      return proposal.toolId.slice(prefix.length);
    }
  }
  if (!tool) return proposal.action ?? 'deleted_tool';
  if (!proposal.action) return tool.name;
  return tool.type === 'builtin'
    ? `${tool.name}_${proposal.action}`
    : proposal.action;
};

// ── Dedup ───────────────────────────────────────────────────────────────────

/**
 * The dedup key for a tool-call proposal: while a matching item is `pending`, a
 * re-proposal returns the existing item instead of filing a second (§3 Phase 2).
 * Keyed by project, proposing agent, tool, action, the resolved arguments and
 * whom the call runs as: resolution runs one item as one identity.
 */
export const computeToolCallDedupKey = (args: {
  projectId: number;
  agentId: string;
  toolId: string;
  action: string;
  arguments: Record<string, unknown>;
  runsAs: ToolCallRunsAs;
}): string => {
  return stableDigest({
    projectId: args.projectId,
    agentId: args.agentId,
    toolId: args.toolId,
    action: args.action,
    arguments: args.arguments,
    runsAs: args.runsAs,
  });
};
