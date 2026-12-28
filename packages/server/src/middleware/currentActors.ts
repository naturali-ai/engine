import { PUBLIC_ID_PREFIXES } from '@naturali/engine-postgresdb';
import createDebug from 'debug';

import type { Context } from '../Context';
import { DomainError } from '../errors';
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

/** A path segment as the router reads it. */
const decoded = (segment: string): string => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

/**
 * The actor a route's `actor_id` parameter names, by the id the caller gave:
 * for what acts on an actor only through its own id.
 */
export const actorAsNamed = (ctx: Context): string => {
  const { actor_id: id } = ctx.params;
  const named: Map<string, string> | undefined = ctx.state.pathActorsAsNamed;
  return named?.get(id) ?? id;
};

/**
 * A refusal that hides or withholds an actor, naming it as the caller did:
 * where an id leads is told only to who may reach the actor there.
 */
const withoutCurrentIds = (args: {
  error: unknown;
  signposts: Map<string, { id: string }>;
}): unknown => {
  const { error, signposts } = args;
  if (!(error instanceof DomainError) || ![403, 404].includes(error.httpStatus))
    return error;
  const asNamed = (text: string): string => {
    return [...signposts].reduce((said, [named, { id }]) => {
      return said.replaceAll(id, named);
    }, text);
  };
  return new DomainError(
    error.code,
    asNamed(error.message),
    error.meta && JSON.parse(asNamed(JSON.stringify(error.meta))),
    {
      cause: error.cause,
      ...(error.relayed && {
        relayed: {
          httpStatus: error.httpStatus,
          code: error.wireCode,
          hint: error.relayedHint,
        },
      }),
    }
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
  const segments = ctx.path.split('/').map((segment: string) => {
    const id = decoded(segment);
    return namesActor(id) ? id : segment;
  });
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
  ctx.state.pathActorsAsNamed = new Map(
    segments.map((named: string) => {
      return [current(named), named];
    })
  );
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
  try {
    await next();
  } catch (error) {
    throw withoutCurrentIds({ error, signposts });
  }
};
