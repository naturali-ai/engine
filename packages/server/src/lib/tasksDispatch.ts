import { db } from '../db';
import { DomainError } from '../errors';
import { createGeneration } from './agentGeneration';
import type { GenerationResult } from './agentGenerationTypes';
import { toolCallTimeoutMs } from './externalToolCall';
import type { GenerationInputMessage } from './generationInputMessages';
import { getOrchestrationQueueDriver } from './orchestration-queue-drivers';
import { startOrchestrationRun } from './orchestrationEngine';
import { executeToolNode } from './orchestrationNodeExecutors';
import { orchestrationQueue } from './orchestrationQueue';
import type { MappedOrchestrationRun } from './orchestrations';
import { kickWorker } from './orchestrationWorker';
import { countItems } from './queue';
import type { PinnedToolContext } from './toolContext';
import { forWork, type WorkAuthority } from './workAuthority';
import type { WorkflowDispatch } from './workflowsValidation';

export type DispatchResult = {
  result: unknown;
  generationId: string | null;
  orchestrationRunId: string | null;
  /**
   * Set only by a `tool` dispatch, which produces neither a generation nor a
   * run. It is that kind's provenance: every automation move must record a
   * machine-readable cause, and for a tool call the tool is it.
   */
  toolId: string | null;
};

/**
 * What a dispatch came to: a result to route now, or an orchestration run
 * started, whose outcome the task waits for on the queue.
 */
export type DispatchOutcome =
  { kind: 'settled'; dispatched: DispatchResult } | { kind: 'started' };

type DispatchStarted = (ids: {
  generationId: string | null;
  orchestrationRunId: string | null;
}) => Promise<void> | void;

/**
 * Shapes a dispatch `input_mapping` result into agent messages: an explicit
 * `messages` array is passed through, a `prompt` string becomes a single user
 * message, and any other non-empty object is JSON-encoded as one user message.
 */
const buildAgentMessages = (
  inputs: Record<string, unknown>
): GenerationInputMessage[] => {
  if (Array.isArray(inputs.messages)) {
    return inputs.messages as GenerationInputMessage[];
  }
  if (typeof inputs.prompt === 'string' && inputs.prompt.length > 0) {
    return [{ role: 'user', content: inputs.prompt }];
  }
  return [{ role: 'user', content: JSON.stringify(inputs) }];
};

/**
 * Runs an `agent` dispatch and exposes the generation's output.
 *
 * An agent dispatch is as request-less as an orchestration one: nothing awaits
 * it, so it runs under the task's stored authority, driving the task. A task
 * holding none runs no tool.
 */
export const runAgentDispatch = async (args: {
  agentId: string;
  projectId: number;
  taskPublicId: string;
  inputs: Record<string, unknown>;
  authority: WorkAuthority | null;
  toolContext?: PinnedToolContext;
  knowledgeConfig?: object;
  onDispatchStarted?: DispatchStarted;
}): Promise<DispatchResult> => {
  const authority = args.authority
    ? forWork({ authority: args.authority, work: args.taskPublicId })
    : null;

  const gen = (await createGeneration({
    agentId: args.agentId,
    projectIds: [args.projectId],
    messages: buildAgentMessages(args.inputs),
    authority,
    toolContext: args.toolContext,
    knowledgeConfig: args.knowledgeConfig,
    stream: false,
    onRecorded: args.onDispatchStarted
      ? ({ generationId }) => {
          return args.onDispatchStarted!({
            generationId,
            orchestrationRunId: null,
          });
        }
      : undefined,
  })) as GenerationResult;

  // `output.model` alone does not identify its provider, so the serving one is
  // kept beside it: a gateway in front of this runtime maps the model back to
  // the name it publishes only once it knows who served it.
  return {
    result: {
      ...(gen.output ?? {}),
      ...(gen.aiProviderId === undefined
        ? {}
        : { ai_provider_id: gen.aiProviderId }),
    },
    generationId: gen.id,
    orchestrationRunId: null,
    toolId: null,
  };
};

/**
 * Runs a `tool` dispatch: one tool call, settled within the dispatch.
 *
 * Delegates to the orchestration engine's `tool` node executor rather than
 * calling `callTool` directly, so a workflow-dispatched call is adjudicated by
 * the same guardrail gate and recorded in the same activity feed as the
 * identical call from an orchestration graph; calling `callTool` here would
 * have created a second, ungoverned path to every tool in the project.
 *
 * Only an `artifact` outcome is a completed dispatch. A guardrail that blocks
 * the call or routes it to human approval produces a result a task dispatch has
 * nowhere to put — there is no run to park and resume — so it fails the
 * dispatch, which `on_failure` can route. An approval-gated tool belongs behind
 * an orchestration dispatch, whose engine can park on it.
 */
export const runToolDispatch = async (args: {
  toolId: string;
  operationId?: string;
  inputMapping?: Record<string, unknown>;
  taskContext: Record<string, unknown>;
  projectId: number;
  taskPublicId: string;
  authority: WorkAuthority | null;
  // A `tool` dispatch carries the same bag its `agent`/`orchestration` siblings
  // do; without it a tool naming a `{{context:}}` header or preset cannot be
  // dispatched from a workflow at all.
  toolContext?: Record<string, string>;
  // Forwarded to an `http` tool as the `Idempotency-Key` request header.
  idempotencyKey?: string;
  abortSignal?: AbortSignal;
}): Promise<DispatchResult> => {
  const authority = args.authority
    ? forWork({ authority: args.authority, work: args.taskPublicId })
    : null;

  const outcome = await executeToolNode({
    node: {
      // Names the dispatching task, so a guardrail reading the node id and an
      // activity entry both point back at what actually made the call.
      id: `task:${args.taskPublicId}`,
      type: 'tool',
      toolId: args.toolId,
      operationId: args.operationId,
      inputMapping: args.inputMapping,
    },
    state: args.taskContext,
    projectId: args.projectId,
    authority,
    toolContext: args.toolContext,
    idempotencyKey: args.idempotencyKey,
    abortSignal: args.abortSignal,
  });

  if (outcome.kind !== 'artifact') {
    throw new DomainError(
      'TOOL_DISPATCH_FAILED',
      `Tool dispatch did not complete: the call was settled as '${outcome.kind}' before returning a result.`,
      { tool_id: args.toolId, outcome: outcome.kind }
    );
  }

  return {
    result: outcome.artifact,
    generationId: null,
    orchestrationRunId: null,
    toolId: args.toolId,
  };
};

/**
 * Whether an earlier delivery started the run. One it created and stopped
 * before queueing is queued here: nothing else drives a `queued` run no task
 * names. Only the internal queue can tell.
 */
const findStartedRun = async (runId: string): Promise<boolean> => {
  const run = await db.OrchestrationRun.findOne({
    where: { publicId: runId },
    attributes: ['id', 'status'],
  });
  if (!run) return false;
  const orchestrationRunId = run.id as number;
  const driver = getOrchestrationQueueDriver();
  if (run.status !== 'queued' || driver.name !== 'postgres') return true;
  const queued = await countItems({
    queue: orchestrationQueue,
    group: String(orchestrationRunId),
  });
  if (queued === 0) {
    await driver.enqueue({ orchestrationRunId, kind: 'continue' });
    kickWorker();
  }
  return true;
};

/**
 * Starts the run under the id its attempt fixed, or finds the one an earlier
 * delivery of the attempt started. Durable mode, never `wait: true`: the
 * scheduler owns the run's waits, and the task's own is an item on the queue.
 */
const startOrchestrationDispatch = async (args: {
  orchestrationId: string;
  projectId: number;
  runId: string;
  inputs: Record<string, unknown>;
  authority: WorkAuthority | null;
  toolContext?: Record<string, string>;
  onRunStarted: () => Promise<void>;
}): Promise<DispatchOutcome> => {
  if (await findStartedRun(args.runId)) {
    await args.onRunStarted();
    return { kind: 'started' };
  }
  await startOrchestrationRun({
    orchestrationPublicId: args.orchestrationId,
    projectIds: [args.projectId],
    input: args.inputs,
    authority: args.authority,
    caller: undefined,
    toolContext: args.toolContext,
    runId: args.runId,
    onRunCreated: args.onRunStarted,
  });
  return { kind: 'started' };
};

/** The failure a settled run came to, or `null` for one that completed. */
export const runFailure = (run: MappedOrchestrationRun): DomainError | null => {
  if (run.status === 'completed') return null;
  const message =
    run.error && typeof run.error === 'object' && 'message' in run.error
      ? String(run.error.message)
      : `Orchestration run ended with status '${run.status}'`;
  return new DomainError('ORCHESTRATION_DISPATCH_FAILED', message, {
    orchestration_run_id: run.id,
    run_status: run.status,
  });
};

// Settles with the dispatch's exposed `{result}` and provenance ids: a
// generation's output or a tool call's return value. An orchestration dispatch
// ends with its run started.
export const runDispatch = async (args: {
  dispatch: WorkflowDispatch;
  projectId: number;
  taskPublicId: string;
  inputs: Record<string, unknown>;
  /**
   * The `{task}` JSON Logic context the dispatch's `input_mapping` was resolved
   * against. `inputs` is that resolution and is what the agent and orchestration
   * kinds consume; a `tool` dispatch needs the unresolved pair instead, because
   * its executor owns the mapping step (and applying it twice would resolve the
   * already-resolved arguments a second time).
   */
  taskContext: Record<string, unknown>;
  // The identity the dispatch runs as, for every kind.
  authority: WorkAuthority | null;
  /**
   * The task's caller context, forwarded as `X-Naturali-Engine-Context-*` headers on the
   * tool calls this dispatch makes. For an orchestration dispatch it is
   * handed to the run, which carries it to every agent node — and to every child
   * run a `loop` or `sub_orchestration` node starts.
   */
  toolContext?: PinnedToolContext;
  /**
   * An `agent` dispatch's per-call `knowledge_config`, read under `authority`
   * as any caller-named config is.
   */
  knowledgeConfig?: object;
  /** The id an `orchestration` dispatch's run takes. */
  runId: string;
  // Called once the dispatch's record exists, before its outcome is known, so
  // the id is persisted while the work is in flight.
  onDispatchStarted: DispatchStarted;
  /** The attempt's key, which a `tool` dispatch sends as `Idempotency-Key`. */
  idempotencyKey: string;
}): Promise<DispatchOutcome> => {
  if (args.dispatch.kind === 'agent') {
    const dispatched = await runAgentDispatch({
      agentId: args.dispatch.agentId!,
      projectId: args.projectId,
      taskPublicId: args.taskPublicId,
      inputs: args.inputs,
      authority: args.authority,
      toolContext: args.toolContext,
      knowledgeConfig: args.knowledgeConfig,
      onDispatchStarted: args.onDispatchStarted,
    });
    return { kind: 'settled', dispatched };
  }

  if (args.dispatch.kind === 'tool') {
    const dispatched = await runToolDispatch({
      toolId: args.dispatch.toolId!,
      operationId: args.dispatch.operationId,
      inputMapping: args.dispatch.inputMapping,
      taskContext: args.taskContext,
      projectId: args.projectId,
      taskPublicId: args.taskPublicId,
      authority: args.authority,
      toolContext: args.toolContext,
      idempotencyKey: args.idempotencyKey,
      // Bounded, so a call older than the bound plus the grace is answered by
      // nobody and may be settled as interrupted.
      abortSignal: AbortSignal.timeout(toolCallTimeoutMs()),
    });
    return { kind: 'settled', dispatched };
  }

  return startOrchestrationDispatch({
    orchestrationId: args.dispatch.orchestrationId!,
    projectId: args.projectId,
    runId: args.runId,
    inputs: args.inputs,
    authority: args.authority,
    toolContext: args.toolContext,
    onRunStarted: async () => {
      await args.onDispatchStarted({
        generationId: null,
        orchestrationRunId: args.runId,
      });
    },
  });
};

/**
 * Extracts the failed generation/run id a dispatch error carries in its meta.
 * `createGeneration` wraps terminal failures in a `DomainError` whose meta holds
 * the `generation_id` (see `recordGenerationFailure`), written snake_case
 * to match the external REST contract. This lets the
 * on_failure-driven transition link the causing record, mirroring the
 * on_complete path's `id: generationId ?? orchestrationRunId` provenance.
 */
export const failedDispatchIds = (
  error: unknown
): { generationId: string | null; orchestrationRunId: string | null } => {
  const meta = error instanceof DomainError ? (error.meta ?? {}) : {};
  const generationId =
    typeof meta.generation_id === 'string' ? meta.generation_id : null;
  const orchestrationRunId =
    typeof meta.orchestration_run_id === 'string'
      ? meta.orchestration_run_id
      : null;
  return { generationId, orchestrationRunId };
};
