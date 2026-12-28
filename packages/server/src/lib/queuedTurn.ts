/**
 * A turn between its acceptance and its start: what the queue stores of it, and
 * the turn a worker that never saw the request makes of that.
 */
import createDebug from 'debug';

import type { CreateGenerationArgs } from './agentGenerationArgs';
import {
  type GenerationContext,
  requireLiveAgent,
  resolveServedAuthority,
} from './agentGenerationContext';
import { resolveGenerationModel } from './agentModelResolution';
import {
  resolveServedAgentVersion,
  withTurnOverrides,
} from './agentServedVersion';
import { normalizeToolChoice } from './agentStepRules';
import { resolveAgentToolSurface } from './agentToolSurface';
import { subjectOfRows } from './callSubject';
import type { PreparedTurn } from './generationDispatch';
import {
  createGenerationProvenance,
  trackGenerationProvenance,
} from './generationProvenance';
import type { QueuedTurn } from './generationQueue';
import { generations } from './generations';
import type { WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:generation');

export const queuedTurnOf = (args: {
  request: Pick<
    CreateGenerationArgs,
    | 'agentId'
    | 'projectIds'
    | 'runProjectId'
    | 'parentTraceId'
    | 'rootTraceId'
    | 'sessionId'
    | 'guardrailContext'
    | 'model'
  > & { traceId: string };
  ctx: GenerationContext;
}): QueuedTurn => {
  const { ctx, request } = args;
  return {
    agentId: request.agentId,
    agentVersion: ctx.agentVersion,
    projectIds: request.projectIds,
    runProjectId: request.runProjectId,
    traceId: request.traceId,
    parentTraceId: request.parentTraceId ?? null,
    rootTraceId: request.rootTraceId ?? null,
    sessionId: request.sessionId,
    messages: ctx.allMessages,
    toolContext: ctx.toolContext ?? null,
    guardrailContext: request.guardrailContext ?? null,
    remainingDepth: ctx.remainingDepth ?? null,
    connectionNotice: ctx.connectionNotice,
    citesSources: ctx.citesSources,
    replayed: ctx.replayed,
    model: request.model,
  };
};

/**
 * The accepted turn, on the agent version it was accepted with. Null when its
 * generation is no longer running: nothing is left to start.
 */
export const restoreQueuedTurn = async (args: {
  generationId: string;
  turn: QueuedTurn;
  authority: WorkAuthority | null;
}): Promise<PreparedTurn | null> => {
  const { authority, generationId, turn } = args;
  log('restoreQueuedTurn: generationId=%s', generationId);
  const row = await generations.findByPublicId({ id: generationId });
  if (row?.status !== 'running') return null;

  const { agentVersion, typedAgent: served } = await resolveServedAgentVersion({
    agent: await requireLiveAgent(turn),
    pinnedVersion: turn.agentVersion,
  });
  const typedAgent = withTurnOverrides({
    typedAgent: served,
    model: turn.model,
  });
  // The turn's agent and end user, as its generation was recorded on admission.
  const subject = await subjectOfRows({
    projectId: row.projectId,
    agentId: row.agentId,
    actorId: row.startedByActorId,
    actorGroupPublicId: row.actorGroupPublicId,
  });
  const { model } = await resolveGenerationModel({
    agentId: turn.agentId,
    typedAgent,
    messages: turn.messages,
    modelOverride: turn.model,
    subject,
  });
  const provenance = createGenerationProvenance({
    untrusted_tool_results: row.untrustedToolResults,
    knowledge_results: row.knowledgeResults,
  });
  const { tools } = await resolveAgentToolSurface({
    agentId: turn.agentId,
    generationId,
    projectIds: turn.projectIds,
    typedAgent,
    agentAuthority: await resolveServedAuthority({
      ...turn,
      typedAgent,
      agentVersion,
    }),
    authority,
    toolContext: turn.toolContext ?? undefined,
    traceId: turn.traceId,
    parentTraceId: turn.parentTraceId,
    rootTraceId: turn.rootTraceId,
    remainingDepth: turn.remainingDepth ?? undefined,
    guardrailContext: turn.guardrailContext,
    sessionId: turn.sessionId,
    provenance,
  });
  trackGenerationProvenance({ generationId, provenance });

  return {
    agentId: turn.agentId,
    traceId: turn.traceId,
    parentTraceId: turn.parentTraceId,
    rootTraceId: turn.rootTraceId,
    ctx: {
      subject,
      model,
      typedAgent,
      generationId,
      provenance,
      allMessages: turn.messages,
      resolvedTools: tools,
      toolsAuthority: authority,
      toolChoice: normalizeToolChoice(typedAgent.toolChoice),
      toolContext: turn.toolContext,
      remainingDepth: turn.remainingDepth,
      connectionNotice: turn.connectionNotice,
      replayed: turn.replayed,
      citesSources: turn.citesSources,
    },
  };
};
