import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import type { SrnParent } from 'src/lib/srnNames';

import { resolveReadProjectIds, resolveWriteProjectPublicId } from './helpers';
import type { ListOwner } from './servedActor';

/**
 * How a list route reads `?project_id`:
 * - `optional`: narrows to that project; absent, the list spans every project
 *   the caller reads (an unrestricted admin: every project).
 * - `implied`: names the one project the route reads, else a project-bound
 *   credential's own; neither is `400`.
 * - `none`: the route declares no selector and spans every project the caller
 *   reads.
 */
export type ProjectSelector = 'optional' | 'implied' | 'none';

export type ListScope = {
  /** `undefined` is no project filter; `[]` matches no project. */
  projectIds: number[] | undefined;
  projectPublicId: string | undefined;
};

/** The scope of a list of people's items. */
export type OwnedListScope = ListScope & {
  /** The one actor the list filters by: the served one, else the one named. */
  actorId: string | undefined;
};

type ListScopeArgs<Owner extends ListOwner | 'nobody'> = {
  ctx: Context;
  action: string;
  resourceType: string;
  /** The parent a nested `resourceType` sits under; with no `id`, every parent. */
  resourceParent?: SrnParent;
  projectSelector: ProjectSelector;
  /**
   * Whose items the list answers. `nobody` states that they are the project's,
   * no person's, or that the operation is closed to a served actor.
   */
  owner: Owner;
};

const queryProjectPublicId = (ctx: Context): string | undefined => {
  const value = ctx.query.project_id;
  if (Array.isArray(value)) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'project_id must be a single value.'
    );
  }
  return value || undefined;
};

const selectedProjectPublicId = (args: {
  ctx: Context;
  projectSelector: ProjectSelector;
}): string | undefined => {
  if (args.projectSelector === 'none') return undefined;
  const projectPublicId = queryProjectPublicId(args.ctx);
  if (args.projectSelector === 'implied') {
    return resolveWriteProjectPublicId({ ctx: args.ctx, projectPublicId });
  }
  return projectPublicId;
};

/**
 * The scope of every list route. `projectSelector` and `owner` are required,
 * so a new list states whether it spans projects and whose items it answers; a
 * list of people's items gets the actor to filter by. A caller permitted in
 * no project gets `[]`, an empty page, never a `403`;
 * `tests/harness/listScopeChokepoint.test.mjs` holds list routes to it.
 */
export function resolveListScope(
  args: ListScopeArgs<'nobody'>
): Promise<ListScope>;
export function resolveListScope(
  args: ListScopeArgs<ListOwner>
): Promise<OwnedListScope>;
export async function resolveListScope(
  args: ListScopeArgs<ListOwner | 'nobody'>
): Promise<ListScope | OwnedListScope> {
  const projectPublicId = selectedProjectPublicId(args);
  const projectIds = await resolveReadProjectIds({
    ctx: args.ctx,
    projectPublicId,
    action: args.action,
    resourceType: args.resourceType,
    resourceParent: args.resourceParent,
  });
  if (args.owner === 'nobody') return { projectIds, projectPublicId };
  return { projectIds, projectPublicId, actorId: args.owner.actorId };
}
