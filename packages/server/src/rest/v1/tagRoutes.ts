import type { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import { isPlainObject } from 'src/lib/plainObject';
import {
  type OperatorSystemTags,
  resolveOperatorSystemTags,
} from 'src/lib/systemTags';
import {
  type SystemTagTarget,
  writeOperatorSystemTags,
} from 'src/lib/systemTagWrites';
import { isStringRecord, type SystemTags } from 'src/lib/tags';

import {
  type AuthenticatedContext,
  requireAdmin,
  requireAuth,
} from './helpers';

export type TagAccess = 'read' | 'write';

/**
 * States the tags a write carries before its route authorizes it, so a policy
 * condition on `iam:RequestTag/<key>` reads them. Every route that writes
 * caller tags calls it ahead of its permission check
 * (`tests/harness/requestTagDeclaration.test.mjs`). A bag that is not a string
 * record declares nothing: the route's own validation still refuses it, after
 * authorization as before.
 */
export const declareRequestTags = (args: {
  ctx: Context;
  tags: unknown;
}): void => {
  if (!isStringRecord(args.tags)) return;
  args.ctx.authUser?.declareRequestTags(args.tags);
};

/** {@link declareRequestTags} for a write whose body carries `tags`. */
export const declareBodyTags = (ctx: Context): void => {
  const body: unknown = ctx.request.body;
  declareRequestTags({
    ctx,
    tags: isPlainObject(body) ? body.tags : undefined,
  });
};

type SystemTagPath = `/${string}/:${string}/system-tags`;

/** A `system-tags` body: the operator's credential (`action`), a string bag. */
const readOperatorSystemTagBody = async (args: {
  ctx: AuthenticatedContext;
  action: string;
  body: unknown;
}): Promise<SystemTags> => {
  await requireAdmin(args.ctx, args.action, null);
  if (!isStringRecord(args.body)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'system_tags must be an object of string values'
    );
  }
  return args.body;
};

/**
 * The operator's `system_tags` the request's create or update body carries,
 * held to the `system-tags` write's rules (`action`, the prefix) before
 * anything is written; `undefined` when the body names none. Any other
 * credential is answered as for an undeclared field (`400`), or `403` when
 * `otherCredential` is `forbidden`.
 */
export const readBodySystemTags = async (args: {
  ctx: AuthenticatedContext;
  action: string;
  otherCredential: 'undeclared' | 'forbidden';
}): Promise<OperatorSystemTags | undefined> => {
  const body: unknown = args.ctx.request.body;
  const systemTags = isPlainObject(body) ? body.system_tags : undefined;
  if (systemTags === undefined) return undefined;
  if (
    args.otherCredential === 'undeclared' &&
    !args.ctx.authUser.unrestricted
  ) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'Unknown field(s): system_tags',
      {
        unknown_fields: ['system_tags'],
      }
    );
  }
  const incoming = await readOperatorSystemTagBody({
    ctx: args.ctx,
    action: args.action,
    body: systemTags,
  });
  return resolveOperatorSystemTags({
    current: null,
    incoming,
    merge: false,
  }) as OperatorSystemTags;
};

/**
 * Mounts `PUT` (replace) and `PATCH` (merge) on one resource's `system-tags`:
 * the operator's keys (`requireAdmin`, `action`), answering the resulting
 * `system_tags`. `resolve` authorizes the record as a write of it.
 */
export const registerSystemTagRoutes = <TResource>(args: {
  router: Router<Context>;
  path: SystemTagPath;
  resolve: (args: {
    ctx: AuthenticatedContext;
    access: 'write';
  }) => Promise<TResource>;
  action: string;
  target: (args: { resource: TResource }) => SystemTagTarget;
}): void => {
  const writeSystem = (merge: boolean) => {
    return async (ctx: Context) => {
      requireAuth(ctx);
      const body = await readOperatorSystemTagBody({
        ctx,
        action: args.action,
        body: ctx.request.body,
      });
      const resource = await args.resolve({ ctx, access: 'write' });
      ctx.body = await writeOperatorSystemTags({
        target: args.target({ resource }),
        systemTags: body,
        merge,
      });
    };
  };

  args.router.put(args.path, writeSystem(false));
  args.router.patch(args.path, writeSystem(true));
};

/**
 * Mounts the tag sub-resource of one tagged resource: `GET` reads the bag,
 * `PUT` replaces it, `PATCH` merges into it. Beside it, `PUT` and `PATCH` on
 * `system-tags` write the operator's keys (`requireAdmin`, `systemTags.action`)
 * and answer the resulting `system_tags`.
 *
 * Authorization stays with the module. `resolve` loads the resource for the
 * requested access and throws `RESOURCE_NOT_FOUND` / `FORBIDDEN` itself, so
 * files keep authorizing by path SRN, sessions by agent, documents through
 * their permission helper. What every tagged resource shares lives here: the
 * body must be a flat bag of string values (`400` otherwise), and the response
 * is the resulting bag, never the resource.
 */
export const registerTagRoutes = <TResource>(args: {
  router: Router<Context>;
  path: `/${string}/:${string}/tags`;
  resolve: (args: {
    ctx: AuthenticatedContext;
    access: TagAccess;
  }) => Promise<TResource>;
  readTags: (args: {
    resource: TResource;
  }) => Promise<Record<string, string> | null>;
  writeTags: (args: {
    resource: TResource;
    tags: Record<string, string>;
    merge: boolean;
  }) => Promise<Record<string, string> | null>;
  systemTags: {
    action: string;
    target: (args: { resource: TResource }) => SystemTagTarget;
  };
}): void => {
  args.router.get(args.path, async (ctx: Context) => {
    requireAuth(ctx);
    const resource = await args.resolve({ ctx, access: 'read' });
    ctx.body = await args.readTags({ resource });
  });

  const write = (merge: boolean) => {
    return async (ctx: Context) => {
      requireAuth(ctx);
      // The body parser hands an empty body over as `{}`, so the whole body
      // is the bag; `String(["a","b"])` is "a,b", hence no coercion.
      const body: unknown = ctx.request.body;
      declareRequestTags({ ctx, tags: body });
      const resource = await args.resolve({ ctx, access: 'write' });
      if (!isStringRecord(body)) {
        throw new DomainError(
          'VALIDATION_FAILED',
          'tags must be an object of string values'
        );
      }
      ctx.body = await args.writeTags({
        resource,
        tags: body,
        merge,
      });
    };
  };

  args.router.put(args.path, write(false));
  args.router.patch(args.path, write(true));

  registerSystemTagRoutes({
    router: args.router,
    path: args.path.replace(/\/tags$/, '/system-tags') as SystemTagPath,
    resolve: args.resolve,
    ...args.systemTags,
  });
};
