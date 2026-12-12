import type { db } from '../db';
import type { GuardrailEvaluationRecord } from './guardrailEvaluationRecord';
import type { OrchestrationNode } from './orchestrations';

/**
 * The shared vocabulary of node execution: what a node hands back, and what the
 * engine persists when a node parks the run.
 *
 * Their own module on purpose, not next to the implementations in
 * `orchestrationNodeExecutors.ts`: that would force every per-node-type file to
 * import that module for a type while the module imported them back. A module
 * that declares types and imports nothing but types cannot be in a cycle.
 *
 * Nothing here executes anything; see `orchestrationNodeDispatch.ts`.
 */

/**
 * The frozen proposal a `decision` node's `proposed_action` or a guarded
 * `tool` node hands to the engine, which opens a decision on it (its source
 * the parked run) when the run settles.
 */
export type ApprovalNodeSpec = {
  toolId: string;
  action?: string;
  arguments: Record<string, unknown>;
  // The approval question's instructions, when the node sets its own.
  instructions?: string | null;
  reasoning: string | null;
  evidence: object | null;
  predictedImpact: string | null;
  expiresInSeconds: number;
  // `${guardrailId}@${version}` of the guardrail that routed this proposal to
  // approval, or null for a `decision` node's own proposal.
  policyVersion: string | null;
  // The guardrail_evaluation records for this proposal, persisted by the
  // engine once the decision exists so they can be cross-linked via
  // `approvalId`. Absent for a `decision` node's own proposal.
  guardrailEvaluationRecords?: GuardrailEvaluationRecord[];
};

/**
 * Describes how a scheduled `wait` should be resumed once its timer elapses.
 * `delay` carries the artifact the delay node produces (the wait is a pure
 * timer, so on resume the node is simply recorded as complete). `poll` carries
 * the next attempt number, so the poll node re-executes from where it left off.
 */
export type WaitResume =
  | { kind: 'delay'; artifact: Record<string, unknown> }
  | { kind: 'poll'; attempt: number }
  | { kind: 'retry'; attempt: number };

/**
 * `child_run` parks a `loop` / `sub_orchestration` node on child runs that have
 * not settled; their settle resumes it, never a caller's payload.
 */
export type RequiredActionType = 'webhook_receive' | 'decision' | 'child_run';

/** The branch label of a failed node: `error:<code>`, the code it recorded. */
export type ErrorLabel = `error:${string}`;

export type NodeExecutionResult =
  | { kind: 'artifact'; artifact: Record<string, unknown>; traceId?: string }
  | { kind: 'condition'; label: string }
  | {
      // A routable outcome, not a run failure: the node is treated like a
      // decision node, so an unlabeled happy-path edge does not auto-follow a
      // blocked action or a failure routed along an error edge.
      kind: 'routed';
      nodeId: string;
      label: 'blocked' | 'tripwire' | 'unknown' | ErrorLabel;
      artifact: Record<string, unknown>;
    }
  | {
      kind: 'requires_action';
      type: RequiredActionType;
      nodeId: string;
      prompt?: string;
      context?: Record<string, unknown>;
      // A proposal the engine opens a decision on when the run parks.
      approvalSpec?: ApprovalNodeSpec;
      // A decision the node already opened, pending a person's answer.
      decisionId?: string;
      expiresAt?: string;
    }
  | {
      // Offloads a long wait to the background scheduler instead of holding
      // the run loop, and its HTTP request, open.
      kind: 'wait';
      nodeId: string;
      resumeInMs: number;
      resume: WaitResume;
    };

export type RequiredAction = {
  type: RequiredActionType;
  nodeId: string;
  prompt?: string;
  context?: Record<string, unknown>;
  // `approvalSpec` is the frozen proposal a decision is opened on at settle
  // time; `decisionId` is the decision the run waits on.
  approvalSpec?: ApprovalNodeSpec;
  decisionId?: string;
  expiresAt?: string;
};

/**
 * A node that paused the run to wait for a timer (delay) or the interval
 * between poll attempts. The engine persists this so the background scheduler
 * can resume the run from `nodeId` once `resumeInMs` has elapsed.
 */
export type ScheduledWait = {
  nodeId: string;
  resumeInMs: number;
  resume: WaitResume;
};

/** The keyed `running` record a side-effecting node execution reserves. */
export type ReservedRow = InstanceType<typeof db.OrchestrationNodeExecution>;

/** The `{ nodeId, nodeDefn, execResult }` shape both the executor and the
 * idempotency replay path return. */
export type NodeOutcome = {
  nodeId: string;
  nodeDefn: OrchestrationNode;
  execResult: NodeExecutionResult;
};
