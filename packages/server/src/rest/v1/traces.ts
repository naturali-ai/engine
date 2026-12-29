import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { purgeTraceContent } from 'src/lib/contentPurge';
import { readsShowing } from 'src/lib/permissionCatalog';
import { isActorsTrace, type TraceOwner } from 'src/lib/traceActor';
import { getTrace, getTraceTree, listTraces, traceRows } from 'src/lib/traces';

import {
  parsePagination,
  requestPrincipalFromCtx,
  requireAuth,
  requireFound,
} from './helpers';
import { resolveListScope } from './listScope';
import { parseStringQuery } from './queryParams';
import { makeItemRouteAuthorizer } from './resourceAccess';
import { servedActor, servedListActor } from './servedActor';
import { servedActorAccess } from './servedActorAccess';

export const tracesRouter = new Router<Context>();

/**
 * Every `/traces/:trace_id` route authorizes against the trace's own SRN rather
 * than the project wildcard a statement naming one trace can never match, and
 * a request serving an actor reaches only that actor's own.
 */
const traceAccess = servedActorAccess({
  access: makeItemRouteAuthorizer({
    findScope: traceRows.findScope,
    resourceType: 'trace',
    shownBy: readsShowing({ module: 'traces', noun: 'Trace' }),
    param: 'trace_id',
    label: 'Trace',
  }),
  param: 'trace_id',
  noun: 'Trace',
  belongs: isActorsTrace,
});

/** Whose traces the request reaches beyond the one it names. */
const traceOwner = (ctx: Context): TraceOwner => {
  const actorId = servedActor(ctx);
  return actorId === null ? 'any' : { actorId };
};

tracesRouter.get('/traces', async (ctx: Context) => {
  requireAuth(ctx);

  const { projectIds } = await resolveListScope({
    ctx,
    action: 'traces:ListTraces',
    resourceType: 'trace',
    projectSelector: 'optional',
  });

  ctx.body = await listTraces({
    projectIds,
    parentTraceId: parseStringQuery({ ctx, name: 'parent_trace_id' }),
    actorId: servedListActor({
      ctx,
      actorId: parseStringQuery({ ctx, name: 'actor_id' }),
    }),
    owner: traceOwner(ctx),
    ...parsePagination(ctx),
  });
});

tracesRouter.get('/traces/:trace_id', async (ctx: Context) => {
  const { projectIds } = await traceAccess.authorizeRead({
    ctx,
    action: 'traces:GetTrace',
  });

  const result = await getTrace({
    projectIds,
    traceId: ctx.params.trace_id,
  });

  ctx.body = result;
});

tracesRouter.get('/traces/:trace_id/tree', async (ctx: Context) => {
  const { projectIds } = await traceAccess.authorizeRead({
    ctx,
    action: 'traces:GetTraceTree',
  });

  const result = await getTraceTree({
    projectIds,
    owner: traceOwner(ctx),
    traceId: ctx.params.trace_id,
  });

  ctx.body = result;
});

/**
 * @openapi
 * DELETE /api/v1/traces/{trace_id}/content
 * operationId: purgeTraceContent
 * Purges the trace's content: deletes its steps object from storage and clears
 * the content columns, cascading to descendant traces and to their generations.
 * The row survives as an auditable skeleton with `content_redacted_at` set, so
 * the erasure is provable rather than a 404 that proves nothing. Idempotent.
 */
tracesRouter.delete('/traces/:trace_id/content', async (ctx: Context) => {
  const { projectIds } = await traceAccess.authorizeWrite({
    ctx,
    action: 'traces:PurgeTraceContent',
  });

  ctx.body = requireFound({
    value: await purgeTraceContent({
      traceId: ctx.params.trace_id,
      projectIds,
      owner: traceOwner(ctx),
      principal: requestPrincipalFromCtx(ctx),
    }),
    label: 'Trace',
    id: ctx.params.trace_id,
  });
});
