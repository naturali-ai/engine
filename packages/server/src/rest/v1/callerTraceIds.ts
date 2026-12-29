import type { Context } from 'src/Context';
import { attachedWork } from 'src/lib/inProcessAuthority';
import { isActorsTrace } from 'src/lib/traceActor';
import { traceRows } from 'src/lib/traces';

import { assertServedActorOwns } from './servedActorAccess';

type TraceIdFields = {
  trace_id?: string;
  parent_trace_id?: string | null;
  root_trace_id?: string | null;
};

/** An id naming no trace yet is free to take; an existing one must be owned. */
const isUnusedOrActorsTrace = async (args: {
  id: string;
  actorId: string;
}): Promise<boolean> => {
  return (
    (await traceRows.findScope({ id: args.id })) === null || isActorsTrace(args)
  );
};

/**
 * The trace ids a request body names, the one reader of them
 * (`tests/harness/servedActor.test.mjs`). A request serving an actor joins or
 * nests under that actor's own traces only.
 *
 * A turn's builtin call is stamped with its running lineage
 * (`buildNaturaliEngineRequestBody`), which no caller wrote and which may hold
 * another actor's generation: only the trace it joins is checked.
 */
export const callerTraceIds = async (args: {
  ctx: Context;
  body: TraceIdFields;
}) => {
  const { ctx, body } = args;
  const lineage = [body.parent_trace_id, body.root_trace_id];
  const named = attachedWork(ctx.req)
    ? [body.trace_id]
    : [body.trace_id, ...lineage];
  for (const id of named) {
    if (id) {
      await assertServedActorOwns({
        ctx,
        id,
        belongs: isUnusedOrActorsTrace,
        noun: 'Trace',
      });
    }
  }
  return {
    traceId: body.trace_id,
    parentTraceId: body.parent_trace_id,
    rootTraceId: body.root_trace_id,
  };
};
