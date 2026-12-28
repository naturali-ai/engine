import {
  generatePublicId,
  PUBLIC_ID_PREFIXES,
} from '@naturali/engine-postgresdb';
import createDebug from 'debug';
import type { AuthUser } from 'src/Context';

import { assertActorSpendPayable } from './actorSpendBindingCharges';
import { actingAgentOf } from './agentAuthority';
import type { CreateGenerationArgs } from './agentGenerationArgs';
import {
  buildGenerationContext,
  type GenerationContext,
} from './agentGenerationContext';
import { buildDepthGuardIfExhausted } from './agentGenerationRecovery';
import type { GenerationResult } from './agentGenerationTypes';
import { type CallSubject, resolveGenerationSubject } from './callSubject';
import type { Transaction } from './dbTransaction';
import { DECIDER_USAGE_SOURCE } from './deciderQuestions';
import { EVAL_USAGE_SOURCE } from './evaluationRunExecution';
import { SCORER_USAGE_SOURCE } from './evaluationToolScorer';
import { isFileClaimRefusal } from './fileLifetime';
import type { GenerationConversation } from './generationAttribution';
import {
  withOriginSession,
  withServedActor,
  withTurnActorGroup,
} from './generationAttribution';
import { type ChainLineage, resolveChainOrRefuse } from './generationChain';
import { runRecordedTurn } from './generationDispatch';
import {
  claimKeyedGeneration,
  type GenerationIdempotency,
  type ReplayedGeneration,
  type RequestedGenerationArgs,
} from './generationIdempotency';
import {
  assertTurnHasMessage,
  type GenerationInputMessage,
} from './generationInputMessages';
import { provenanceForNewRow } from './generationProvenance';
import { enqueueGeneration } from './generationQueue';
import { createGenerationRecord } from './generations';
import { gateGenerationStart } from './generationStartGate';
import { loggableError } from './loggableError';
import { assertGenerationProjectAcceptsWork } from './projectPause';
import { queuedTurnOf } from './queuedTurn';
import { quotaBreachError } from './quotaEnforcement';
import { checkGenerationQuota } from './quotaGates';
import { admitSharedCall } from './shareCaps';
import { assertValidToolContext } from './toolContext';
import { resolveTraceContentModeForAgent } from './traceContentPolicy';
import type { WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:generation');

export type { GenerationResult };

/** What {@link resolveContextAndRecord} needs to build a turn and record it. */
type ResolveContextArgs = {
  subject: CallSubject | null;
  generationId?: string;
  agentId: string;
  projectIds?: number[];
  runProjectId?: number;
  messages: GenerationInputMessage[];
  authority: WorkAuthority | null;
  authUser?: AuthUser;
  toolContext?: Record<string, string>;
  traceId: string;
  parentTraceId?: string | null;
  rootTraceId?: string | null;
  rootGenerationId?: string | null;
  initiatorGenerationId?: string | null;
  remainingDepth?: number;
  knowledgeConfig?: object;
  citationConfig?: object;
  actionId?: string;
  triggerId?: string;
  orchestrationRunId?: string;
  nodeId?: string;
  nodeAttempt?: number;
  sessionId?: string;
  actorId?: string;
  conversation?: GenerationConversation;
  metadata?: Record<string, unknown> | null;
  guardrailContext?: Record<string, unknown> | null;
  pinnedAgentVersion?: number | null;
  source?: string | null;
  idempotency?: GenerationIdempotency;
  outputSchemaOverride?: Record<string, unknown>;
  model?: string;
  timezone?: unknown;
  connectionNotice?: boolean;
  /** Leaves the turn to the queue, in the transaction that records it. */
  background: boolean;
};

/** The generation, and its tool call, whose turn made the request. */
const callerGenerationOf = (authUser: AuthUser | undefined) => {
  return {
    parentCall: authUser?.toolCall,
    callingGenerationId: authUser?.fromGeneration,
  };
};

/**
 * How the turn is left to the queue, or undefined for one that runs in this
 * process: a turn a caller waits on, and a zero-retention one, whose content
 * is written nowhere.
 */
const enqueueOf = async (args: {
  request: ResolveContextArgs;
  ctx: GenerationContext;
}) => {
  const { ctx, request } = args;
  if (!request.background) return undefined;
  const projectId = ctx.typedAgent.project.id;
  const mode = await resolveTraceContentModeForAgent({
    projectDbId: projectId,
    agentPublicId: request.agentId,
  });
  if (mode === 'none') return undefined;
  return (transaction: Transaction) => {
    return enqueueGeneration({
      generationId: ctx.generationId,
      projectId,
      turn: queuedTurnOf({ request, ctx }),
      authority: request.authority,
      transaction,
    });
  };
};

const resolveContextAndRecord = async (
  args: ResolveContextArgs
): Promise<{ ctx: GenerationContext; queued: boolean }> => {
  const ctx = await buildGenerationContext({
    subject: args.subject,
    generationId: args.generationId,
    agentId: args.agentId,
    projectIds: args.projectIds,
    runProjectId: args.runProjectId,
    messages: args.messages,
    authority: args.authority,
    authUser: args.authUser,
    toolContext: args.toolContext,
    traceId: args.traceId,
    parentTraceId: args.parentTraceId,
    rootTraceId: args.rootTraceId,
    remainingDepth: args.remainingDepth,
    knowledgeConfig: args.knowledgeConfig,
    citationConfig: args.citationConfig,
    guardrailContext: args.guardrailContext,
    // Carries the end user into config resolution: a staged rollout keys its
    // split on the actor behind this session, so the same end user keeps the
    // same agent version across calls.
    sessionId: args.sessionId,
    actorId: args.actorId,
    pinnedAgentVersion: args.pinnedAgentVersion,
    outputSchemaOverride: args.outputSchemaOverride,
    model: args.model,
    initiatorGenerationId: args.initiatorGenerationId,
    conversation: args.conversation,
    timezone: args.timezone,
    connectionNotice: args.connectionNotice,
  });

  const enqueue = await enqueueOf({ request: args, ctx });

  // Awaited so the record reliably exists before the generation runs and a
  // failure can be persisted on it. Creation failures are non-fatal, but for a
  // queued turn: its item is written with the record.
  await createGenerationRecord({
    publicId: ctx.generationId,
    projectId: ctx.typedAgent.project.id as number,
    agentId: args.agentId,
    traceId: args.traceId,
    parentTraceId: args.parentTraceId,
    rootTraceId: args.rootTraceId,
    rootGenerationId: args.rootGenerationId,
    initiatorGenerationId: args.initiatorGenerationId ?? null,
    // Stored: work resuming after the request is gone runs under it.
    authority: args.authority,
    actsAsAgent: actingAgentOf(ctx.agentAuthority),
    // Typed FK columns, not metadata keys: this is identity the platform
    // enforces and caps spend on, so it must not live in a caller-writable bag.
    sessionId: args.sessionId ?? null,
    actorId: args.actorId,
    // The conversation this turn served, so a memory assertion recorded against
    // the generation can be walked up to the conversation the fact was learned
    // in, and a turn resumed from a pause is stored where this one would have
    // been. Absent on every other entry point — there is no conversation behind
    // a direct generation, a trigger or an orchestration node. No `?? null`:
    // the record writer normalizes it, and a branch here would cost this
    // function its complexity budget, as the note on `nodeAttempt` below records.
    conversation: args.conversation,
    // Usage attribution and the served agent version: typed columns, for the
    // same reason. `metadata` carries only what the caller sent.
    actionId: args.actionId ?? null,
    triggerId: args.triggerId ?? null,
    orchestrationRunId: args.orchestrationRunId ?? null,
    nodeId: args.nodeId ?? null,
    // Unlike its siblings above, this needs no `?? null`: `attributionColumns`
    // already normalizes an absent attribution field to null. Adding one back
    // would also push this function past its complexity ceiling.
    nodeAttempt: args.nodeAttempt,
    agentVersion: ctx.agentVersion ?? null,
    clock: ctx.clock,
    source: args.source ?? null,
    metadata: args.metadata ?? null,
    // The turn's own input, so a completed generation stays promotable into an
    // eval dataset item long after the request that produced it is gone.
    inputMessages: ctx.inputMessages,
    systemAdditions: ctx.systemAdditions,
    toolSurface: ctx.toolSurface,
    retrieval: ctx.retrieval,
    citesSources: ctx.citesSources,
    attachedSources: ctx.attachedSources,
    provenance: provenanceForNewRow(ctx.provenance),
    idempotency: args.idempotency,
    enqueue,
    ...callerGenerationOf(args.authUser),
  }).catch((error) => {
    if (enqueue) throw error;
    // Write failures that must not be swallowed: a keyed turn that runs with
    // no record would run again on a repeat, a claimed single-use file means
    // another generation owns it, and a starter that named the generation
    // finds it by its record.
    if (args.idempotency || args.generationId || isFileClaimRefusal(error)) {
      throw error;
    }
    log(
      'resolveContextAndRecord: failed to create generation record generationId=%s error=%o',
      ctx.generationId,
      loggableError(error)
    );
  });

  return { ctx, queued: enqueue !== undefined };
};

export type { CreateGenerationArgs };

/**
 * Everything that must happen before the provider is called: input validation,
 * the depth guard, the quota check, and writing the `running` generation
 * record. Split out so the blocking and background entry points share one
 * ordering — a background caller must still get a real `400`/`404`/`429` for a
 * bad request, and must still get a generation id that already exists in the
 * database before the response is written.
 */
type GenerationPrep =
  | { kind: 'short_circuit'; result: GenerationResult }
  | ({
      kind: 'ready';
      ctx: GenerationContext;
      traceId: string;
      /** An item of the queue starts the turn. */
      queued: boolean;
    } & ChainLineage);

/**
 * Before any context building or provider call, so a breached budget meters
 * nothing. Fails open on an infrastructure error: a quota is cost control, not
 * authorization, so one unmetered window beats blocking every generation.
 */
const admitWithinQuota = async (
  args: CreateGenerationArgs
): Promise<CallSubject | null> => {
  const subject = await resolveGenerationSubject({
    agentId: args.agentId,
    projectIds: args.projectIds,
    runProjectId: args.runProjectId,
    sessionId: args.sessionId,
    actorId: args.actorId,
    authority: args.authority,
  });
  if (subject) {
    const quotaBreach = await checkGenerationQuota({ subject });
    if (quotaBreach) throw quotaBreachError(quotaBreach);
    await assertActorSpendPayable({ subject });
  }
  if (args.runProjectId !== undefined) {
    await admitSharedCall({
      resourceType: 'agent',
      resourceId: args.agentId,
      projectId: args.runProjectId,
    });
  }
  return subject;
};

const prepareGeneration = async (
  request: CreateGenerationArgs,
  { background }: { background: boolean } = { background: false }
): Promise<GenerationPrep> => {
  const args = await withTurnActorGroup(
    withOriginSession(withServedActor(request))
  );
  // Rejects a key that could not become a header before any provider call or
  // metering happens, covering every path but the session's own write-time check.
  assertValidToolContext(args.toolContext);
  assertTurnHasMessage({ messages: args.messages });
  await gateGenerationStart(args);

  // A run node's, an eval item's or a decision's turn was admitted with its
  // run or decision; the pause was checked there, before the record existed.
  const admitted =
    args.source === EVAL_USAGE_SOURCE ||
    args.source === DECIDER_USAGE_SOURCE ||
    args.source === SCORER_USAGE_SOURCE;
  if (!args.orchestrationRunId && !admitted) {
    await assertGenerationProjectAcceptsWork({
      agentPublicId: args.agentId,
      runProjectId: args.runProjectId,
    });
  }

  const maxDepth = args.remainingDepth ?? 10;
  const traceId = args.traceId ?? generatePublicId(PUBLIC_ID_PREFIXES.trace);

  const depthGuard = await buildDepthGuardIfExhausted({
    ...args,
    maxDepth,
    traceId,
  });
  if (depthGuard) return { kind: 'short_circuit', result: depthGuard };

  // A declared initiator is what makes a turn a continuation: its lineage and
  // its budget are both resolved from that one field.
  const chain = await resolveChainOrRefuse({ ...args, traceId });
  if (chain.kind === 'refused') {
    return { kind: 'short_circuit', result: chain.result };
  }
  const { lineage } = chain;

  const subject = await admitWithinQuota(args);

  const { ctx, queued } = await resolveContextAndRecord({
    subject,
    generationId: args.generationId,
    agentId: args.agentId,
    projectIds: args.projectIds,
    runProjectId: args.runProjectId,
    messages: args.messages,
    authority: args.authority,
    authUser: args.authUser,
    toolContext: args.toolContext,
    traceId,
    ...lineage,
    initiatorGenerationId: args.initiatorGenerationId,
    remainingDepth: maxDepth,
    knowledgeConfig: args.knowledgeConfig,
    citationConfig: args.citationConfig,
    actionId: args.actionId,
    triggerId: args.triggerId,
    orchestrationRunId: args.orchestrationRunId,
    nodeId: args.nodeId,
    nodeAttempt: args.nodeAttempt,
    sessionId: args.sessionId,
    actorId: args.actorId,
    conversation: args.conversation,
    metadata: args.metadata,
    guardrailContext: args.guardrailContext,
    pinnedAgentVersion: args.pinnedAgentVersion,
    source: args.source,
    idempotency: args.idempotency,
    outputSchemaOverride: args.outputSchemaOverride,
    model: args.model,
    timezone: args.timezone,
    connectionNotice: args.connectionNotice,
    background,
  });

  return { kind: 'ready', ctx, traceId, queued, ...lineage };
};

const runPreparedGeneration = async (args: {
  request: CreateGenerationArgs;
  prep: GenerationPrep;
}): Promise<GenerationResult | ReadableStream> => {
  const { request, prep } = args;
  if (prep.kind === 'short_circuit') return prep.result;

  log(
    'createGeneration: agentId=%s stream=%s',
    request.agentId,
    request.stream
  );
  return runRecordedTurn({
    turn: { ...prep, agentId: request.agentId },
    stream: request.stream,
    abortSignal: request.abortSignal,
    onTextDelta: request.onTextDelta,
    onRecorded: request.onRecorded,
  });
};

export const createGeneration = async (
  args: CreateGenerationArgs
): Promise<GenerationResult | ReadableStream> => {
  return runPreparedGeneration({
    request: args,
    prep: await prepareGeneration(args),
  });
};

/**
 * `createGeneration` under a caller's idempotency key: a request whose key is
 * already claimed answers the handle of the generation it names and runs
 * nothing.
 */
export const createIdempotentGeneration = async (
  args: RequestedGenerationArgs & { idempotencyKey: string }
): Promise<GenerationResult | ReadableStream | ReplayedGeneration> => {
  const prep = await claimKeyedGeneration({
    request: args,
    prepare: prepareGeneration,
  });
  if (prep.kind === 'replay') return prep.replayed;
  return runPreparedGeneration({ request: args, prep });
};

/**
 * The recorded turn of a generation no caller waits for, left to the queue
 * unless its content may not be written. `startGeneration` runs or hands it over.
 */
export const prepareBackgroundGeneration = (args: RequestedGenerationArgs) => {
  return claimKeyedGeneration({
    request: args,
    prepare: (request) => {
      return prepareGeneration(request, { background: true });
    },
  });
};

// Re-exported so `rest/v1/agentGeneration.ts` and `sessionOperations.ts` keep
// importing the two halves of a generation from one module.
export { submitToolOutputs } from './agentToolOutputs';
