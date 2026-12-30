import type { Context } from '../Context';
import { DomainError, renderServedRoute } from '../errors';
import {
  getOperationIam,
  getServedActorConfinement,
  matchOpenApiPath,
} from '../lib/openapiSpec';
import { servedActor } from '../rest/v1/servedActor';
import { recordAuthorizationDecision } from './audit';

type Next = () => Promise<void>;

/** The operation a `HEAD` runs is its `GET`. */
const operationMethod = (ctx: Context): string => {
  return ctx.method === 'HEAD' ? 'GET' : ctx.method;
};

/**
 * Closes to a request serving an actor every operation declared `refused`, and
 * every one that declares nothing, before its handler runs. An in-process
 * `builtin` call and an MCP tool call cross the same stack.
 */
export const servedActorMiddleware = async (ctx: Context, next: Next) => {
  const actor = servedActor(ctx);
  if (actor === null) return next();

  const path = matchOpenApiPath({ path: ctx.path });
  const operation = path && { method: operationMethod(ctx), path };
  const confinement = operation && getServedActorConfinement(operation);
  if (confinement === 'own' || confinement === 'shared') return next();

  const iam = operation && getOperationIam(operation);
  if (iam) {
    recordAuthorizationDecision(ctx, { action: iam.action, allowed: false });
  }
  throw new DomainError(
    'SERVED_ACTOR_REFUSED',
    `${renderServedRoute({ method: ctx.method, path: path ?? ctx.path })} is closed to a request serving an actor, and this one serves ${actor}.`,
    { actor_id: actor }
  );
};
