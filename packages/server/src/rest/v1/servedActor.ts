import type { Context } from 'src/Context';
import type { DomainError } from 'src/errors';
import { actorGroupOf } from 'src/lib/actorGroupCaps';
import { actorMismatch } from 'src/lib/servedActorNaming';

/**
 * The end user a request serves: a session turn's builtin call, an
 * `On-Behalf-Of` assertion naming one, a project key's `Actor-Id` header, or an
 * actor access token. Every route
 * of an actor-owned item (session, conversation, memory, playbook case) reads
 * it here, so the request reaches that actor's items only
 * (`tests/harness/servedActor.test.mjs`).
 */
export const servedActor = (ctx: Context): string | null => {
  return ctx.authUser?.actor ?? null;
};

/** The actor group the request acts in, from its credential or its work. */
export const servedActorGroup = (ctx: Context): string | null => {
  return actorGroupOf(ctx.authUser?.terms.caps)?.group ?? null;
};

/**
 * The `actor_id` an item is created with. A request serving an actor names
 * that actor, so an item's owner is always explicit.
 */
export const servedCreateActor = <T>(args: { ctx: Context; actorId: T }): T => {
  const actor = servedActor(args.ctx);
  if (actor !== null && args.actorId !== actor) throw actorMismatch(actor);
  return args.actorId;
};

/**
 * The actor a listing filters by: the served actor, else the one the call
 * names. Naming another actor than the served one is refused.
 */
export const servedListActor = (args: {
  ctx: Context;
  actorId: string | undefined;
}): string | undefined => {
  const actor = servedActor(args.ctx);
  if (actor === null) return args.actorId;
  if (args.actorId !== undefined && args.actorId !== actor) {
    throw actorMismatch(actor);
  }
  return actor;
};

/** Whether an item is outside the actor the request serves. */
export const outsideServedActor = (args: {
  ctx: Context;
  actorId: string | null | undefined;
}): boolean => {
  const actor = servedActor(args.ctx);
  return actor !== null && args.actorId !== actor;
};

/**
 * Refuses an item outside the served actor (another actor's, or no actor's)
 * as if it did not exist.
 */
export const assertServedActorItem = (args: {
  ctx: Context;
  actorId: string | null | undefined;
  notFound: () => DomainError;
}): void => {
  if (outsideServedActor(args)) throw args.notFound();
};

const resolvedOwner = Symbol('list owner');

/**
 * Whose items a list answers. Only the two functions below build one, so a
 * list cannot filter by an actor the request may not name.
 */
export type ListOwner = {
  readonly [resolvedOwner]: true;
  /** The one actor the list filters by; `undefined` is every actor. */
  readonly actorId: string | undefined;
};

/** The served actor, else the one the call names; naming another is refused. */
export const namedListOwner = (args: {
  ctx: Context;
  actorId: string | undefined;
}): ListOwner => {
  return { [resolvedOwner]: true, actorId: servedListActor(args) };
};

/** The served actor, for a list whose call names none. */
export const servedListOwner = (ctx: Context): ListOwner => {
  return { [resolvedOwner]: true, actorId: servedActor(ctx) ?? undefined };
};
