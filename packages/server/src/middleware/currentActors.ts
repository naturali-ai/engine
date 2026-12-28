import { PUBLIC_ID_PREFIXES } from '@naturali/engine-postgresdb';
import createDebug from 'debug';

import type { Context } from '../Context';
import { signpostsAmong } from '../lib/actorResolution';
import { isPlainObject } from '../lib/plainObject';

const log = createDebug('naturali-engine:currentActors');

type Next = () => Promise<void>;

/** The query parameters and body fields that name an actor, on every route. */
const ACTOR_FIELDS = ['actor_id', 'scope_ref'];

/** A playbook case may be keyed by its actor: its `subject` names one too. */
const CASE_PATH = /^\/api\/v1\/(?:playbook-cases|playbooks\/[^/]+\/cases)\/?$/;

const namesActor = (value: unknown): value is string => {
  return (
    typeof value === 'string' && value.startsWith(PUBLIC_ID_PREFIXES.actor)
  );
};

/**
 * Rewrites each actor a request names, in its path, query and body, to the
 * one that id leads to, before any permission check: an actor joined into
 * another (`lib/actorUnion.ts`) is reached, and refused, as the one that
 * stays. Text the caller owns (metadata, inputs, a `tool_context`) is not read.
 */
export const currentActorsMiddleware = async (
  ctx: Context,
  next: Next
): Promise<void> => {
  const fields = CASE_PATH.test(ctx.path)
    ? [...ACTOR_FIELDS, 'subject']
    : ACTOR_FIELDS;
  const { body } = ctx.request;
  const segments = ctx.path.split('/');
  const bag = isPlainObject(body) ? body : {};
  const signposts = await signpostsAmong(
    [
      ...segments,
      ...fields.flatMap((field) => {
        return [ctx.query[field], bag[field]].flat();
      }),
    ].filter(namesActor)
  );
  if (signposts.size === 0) return next();

  log('%s %s names %d joined actors', ctx.method, ctx.path, signposts.size);
  const current = <T>(value: T): T | string => {
    return (namesActor(value) && signposts.get(value)?.id) || value;
  };
  ctx.path = segments.map(current).join('/');
  for (const field of fields) {
    const named = ctx.query[field];
    if (named !== undefined) {
      ctx.query = {
        ...ctx.query,
        [field]: Array.isArray(named) ? named.map(current) : current(named),
      };
    }
    if (Object.hasOwn(bag, field)) bag[field] = current(bag[field]);
  }
  return next();
};
