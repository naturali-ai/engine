import type { Context } from 'src/Context';
import { findActor } from 'src/lib/actorResolution';
import { findTraceDbId } from 'src/lib/generationTrace';
import { attachedWork } from 'src/lib/inProcessAuthority';
import { isActorsTrace } from 'src/lib/traceActor';
import { traceRows } from 'src/lib/traces';

import { assertServedActorOwns } from './servedActorAccess';

type TraceIdFields = {
  trace_id?: string;
  parent_trace_id?: string | null;
  root_trace_id?: string | null;
};

type Owned = { id: string; actorId: string };

/** A trace id is unique across projects: one taken in any project is not free. */
const isUnusedOrActorsTrace = async (args: Owned): Promise<boolean> => {
  return (
    (await traceRows.findScope({ id: args.id })) === null || isActorsTrace(args)
  );
};

/**
 * A lineage id is linked only in the turn's project, the served actor's: one
 * naming no trace there links nothing, as an unknown id does.
 */
const isUnlinkedOrActorsTrace = async (args: Owned): Promise<boolean> => {
  const actor = await findActor({
    where: { publicId: args.actorId },
    attributes: ['projectId'],
  });
  if (!actor) return false;
  const linked = await findTraceDbId({
    traceId: args.id,
    projectId: actor.projectId,
  });
  return linked === null || isActorsTrace(args);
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
  const joined = [{ id: body.trace_id, belongs: isUnusedOrActorsTrace }];
  const lineage = [body.parent_trace_id, body.root_trace_id].map((id) => {
    return { id, belongs: isUnlinkedOrActorsTrace };
  });
  const named = attachedWork(ctx.req) ? joined : [...joined, ...lineage];
  for (const { id, belongs } of named) {
    if (id) {
      await assertServedActorOwns({ ctx, id, belongs, noun: 'Trace' });
    }
  }
  return {
    traceId: body.trace_id,
    parentTraceId: body.parent_trace_id,
    rootTraceId: body.root_trace_id,
  };
};
