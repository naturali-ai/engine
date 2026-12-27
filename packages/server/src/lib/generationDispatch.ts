import type { CreateGenerationArgs } from './agentGenerationArgs';
import type { GenerationContext } from './agentGenerationContext';
import type { GenerationResult } from './agentGenerationTypes';
import { runNonStreamGeneration } from './agentNonStreamGeneration';
import { runStreamGeneration } from './agentStreamGeneration';
import type { TextDeltaSink } from './answerTextDeltas';
import { recordGenerationFailure } from './generationLifecycle';
import { assertStreamingSupportsOutputSchema } from './outputSchema';

/** A recorded turn, ready for its model call. */
export type PreparedTurn = {
  ctx: Pick<
    GenerationContext,
    | 'subject'
    | 'model'
    | 'allMessages'
    | 'resolvedTools'
    | 'toolsAuthority'
    | 'typedAgent'
    | 'toolChoice'
    | 'generationId'
    | 'toolContext'
    | 'remainingDepth'
    | 'connectionNotice'
    | 'provenance'
    | 'replayed'
    | 'citesSources'
  >;
  traceId: string;
  agentId: string;
  parentTraceId?: string | null;
  rootTraceId?: string | null;
};

type TurnTransport = {
  stream?: boolean;
  abortSignal?: AbortSignal;
  onTextDelta?: TextDeltaSink;
};

const dispatchGeneration = (
  args: PreparedTurn & TurnTransport
): Promise<GenerationResult | ReadableStream> => {
  const turn = {
    subject: args.ctx.subject,
    model: args.ctx.model,
    allMessages: args.ctx.allMessages,
    resolvedTools: args.ctx.resolvedTools,
    toolsAuthority: args.ctx.toolsAuthority,
    typedAgent: args.ctx.typedAgent,
    toolChoice: args.ctx.toolChoice,
    generationId: args.ctx.generationId,
    traceId: args.traceId,
    agentId: args.agentId,
    parentTraceId: args.parentTraceId ?? null,
    rootTraceId: args.rootTraceId ?? null,
    toolContext: args.ctx.toolContext ?? null,
    remainingDepth: args.ctx.remainingDepth ?? null,
    connectionNotice: args.ctx.connectionNotice,
    provenance: args.ctx.provenance,
    replayed: args.ctx.replayed,
    abortSignal: args.abortSignal,
    citesSources: args.ctx.citesSources,
  };
  if (!args.stream) {
    return runNonStreamGeneration({ ...turn, onTextDelta: args.onTextDelta });
  }
  assertStreamingSupportsOutputSchema(args.ctx.typedAgent.outputSchema);
  return runStreamGeneration(turn);
};

/** Runs a recorded turn; a failure is recorded on its generation, then thrown. */
export const runRecordedTurn = async (
  args: TurnTransport & {
    turn: PreparedTurn;
    /** Called before the provider is. */
    onRecorded?: CreateGenerationArgs['onRecorded'];
  }
): Promise<GenerationResult | ReadableStream> => {
  const { turn, onRecorded, ...transport } = args;
  const { ctx, traceId } = turn;
  const { generationId } = ctx;
  try {
    await onRecorded?.({ generationId, traceId });
    return await dispatchGeneration({ ...turn, ...transport });
  } catch (error) {
    throw await recordGenerationFailure({
      subject: ctx.subject,
      generationId,
      traceId,
      error,
      model: ctx.model,
      // Where the failure is announced.
      projectId: ctx.typedAgent.project.id,
      replayed: ctx.replayed,
      stepsAlreadySpent: 0,
    });
  }
};
