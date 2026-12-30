import { createGeneration } from './agentGeneration';
import { startEvalRun } from './evaluationRuns';
import { startOrchestrationRun } from './orchestrationEngine';
import type { PinnedToolContext } from './toolContext';
import { startToolCall } from './tools';
import { buildAgentMessages } from './triggerDispatch';
import { targetRecordId, targetResult } from './triggerFiringTargets';
import { fireWorkflowTransitions } from './triggerWorkflowTarget';
import type { WorkAuthority } from './workAuthority';

/**
 * How a firing reaches each kind of target.
 *
 * Separate from `triggerDispatch.ts` — which owns the firing's lifecycle, its
 * credentials and its record — because the two answer different questions. A
 * new target type is a new entry here and nothing else; a change to how a
 * firing is recorded touches none of this.
 */

export type DispatchArgs = {
  targetType: string;
  targetId: string;
  action: string | null;
  projectId: number;
  input: Record<string, unknown>;
  toolContext?: PinnedToolContext;
  authority: WorkAuthority | null;
  triggerId: string;
  firingId: string;
  /** Called right before what must not happen twice, once per start. */
  markStarted: () => Promise<void>;
};

const dispatchToOrchestration = async (
  args: DispatchArgs
): Promise<Record<string, unknown>> => {
  const run = await startOrchestrationRun({
    orchestrationPublicId: args.targetId,
    projectIds: [args.projectId],
    input: args.input,
    toolContext: args.toolContext,
    authority: args.authority,
    caller: undefined,
    wait: true,
    triggerId: args.triggerId,
    runId: targetRecordId(args),
    onRunCreated: args.markStarted,
  });
  return targetResult({ ...args, ...run });
};

const dispatchToAgent = async (
  args: DispatchArgs
): Promise<Record<string, unknown>> => {
  const generation = await createGeneration({
    agentId: args.targetId,
    projectIds: [args.projectId],
    messages: buildAgentMessages(args.input),
    stream: false,
    toolContext: args.toolContext,
    authority: args.authority,
    triggerId: args.triggerId,
    generationId: targetRecordId(args),
    onRecorded: args.markStarted,
  });
  // stream:false always resolves to a GenerationResult.
  const result = generation as {
    id: string;
    status: string;
    output?: { content?: string };
  };
  return targetResult({
    ...args,
    id: result.id,
    status: result.status,
    output: result.output?.content,
  });
};

const dispatchToEval = async (
  args: DispatchArgs
): Promise<Record<string, unknown>> => {
  // Always background: an eval is one generation per dataset item with no cap
  // on the count, so blocking a scheduler tick on it is the case
  // `sync-async.md` rules out. The firing records the run id to poll.
  const run = await startEvalRun({
    evalId: args.targetId,
    projectIds: [args.projectId],
    wait: false,
    agentVersion: args.input.agent_version,
    baselineRunId: args.input.baseline_run_id,
    toolContext: args.toolContext,
    triggerId: args.triggerId,
    authority: args.authority,
    caller: undefined,
    runId: targetRecordId(args),
  });
  return targetResult({
    ...args,
    id: run.id,
    status: run.status,
    output: null,
  });
};

const dispatchToTool = async (
  args: DispatchArgs
): Promise<Record<string, unknown>> => {
  await args.markStarted();
  const output = await startToolCall({
    // A firing is a call of this tool, so its guardrails decide it — a trigger
    // is not a way to reach a tool the project has classified as forbidden.
    guardrails: 'apply',
    id: args.targetId,
    projectId: args.projectId,
    reach: 'shares',
    action: args.action ?? undefined,
    input: args.input,
    toolContext: args.toolContext,
    authority: args.authority,
    attribution: { triggerId: args.triggerId },
  });
  return targetResult({
    targetType: 'tool',
    id: null,
    status: 'completed',
    output,
  });
};

const dispatchToWorkflow = async (
  args: DispatchArgs
): Promise<Record<string, unknown>> => {
  await args.markStarted();
  const output = await fireWorkflowTransitions({
    workflowId: args.targetId,
    projectId: args.projectId,
    input: args.input,
    authority: args.authority,
  });
  return targetResult({
    ...args,
    id: null,
    status: 'completed',
    output,
  });
};

const TARGET_DISPATCHERS: Record<
  string,
  (args: DispatchArgs) => Promise<Record<string, unknown>>
> = {
  orchestration: dispatchToOrchestration,
  agent: dispatchToAgent,
  eval: dispatchToEval,
  workflow: dispatchToWorkflow,
};

export const dispatchToTarget = async (
  args: DispatchArgs
): Promise<Record<string, unknown>> => {
  const dispatch = TARGET_DISPATCHERS[args.targetType] ?? dispatchToTool;
  return dispatch(args);
};
