/**
 * What a deploy by a request serving an actor may reach: that actor's items.
 * Asked before anything is applied (`formationsServedPreflight.ts`), and by
 * each write on what it resolved to (`formationsResourceHandlers.ts`).
 */
import createDebug from 'debug';
import { DomainError } from 'src/errors';

import { getFormationModule } from './formationsRegistry';
import type {
  FormationActorOwned,
  FormationModuleAuthorization,
} from './formationsTypes';
import { listActionConfinements } from './openapiSpec';
import { mayRunForActor } from './servedActorNaming';

const log = createDebug('naturali-engine:formations');

type Resource = {
  /** The actor the request serves; `null` when it serves none. */
  serves: string | null;
  resourceType: string;
  logicalId?: string;
};

/**
 * Whether an operation the type's writes stand for is `refused` to a request
 * serving an actor, or states nothing, as `middleware/servedActor.ts` reads it.
 * A registered type has no such operation: its registration states it.
 */
const closedToServed = (
  authorization: FormationModuleAuthorization
): boolean => {
  if ('operatorRegistered' in authorization) {
    return authorization.servedActor !== 'shared';
  }
  const { create, update, delete: remove } = authorization;
  return [create, update, remove].some((action) => {
    if (action === undefined) return false;
    const confinements = listActionConfinements(action);
    return (
      confinements.length === 0 ||
      confinements.some((confinement) => {
        return confinement !== 'own' && confinement !== 'shared';
      })
    );
  });
};

const isClosed = (args: Resource): args is Resource & { serves: string } => {
  const formationModule = getFormationModule(args);
  return (
    args.serves !== null &&
    formationModule !== undefined &&
    closedToServed(formationModule.authorization)
  );
};

/** Refuses a type whose own routes answer `SERVED_ACTOR_REFUSED`. */
const assertOpen = (args: Resource): void => {
  if (!isClosed(args)) return;
  const { serves, resourceType, logicalId } = args;
  throw new DomainError(
    'SERVED_ACTOR_REFUSED',
    `A ${resourceType} is closed to a request serving an actor, and this one serves ${serves}: '${logicalId}' is not deployed.`,
    { actor_id: serves, logical_id: logicalId, resource_type: resourceType }
  );
};

/** What the type holds a served actor to; `null` when nothing is held. */
const heldBy = (
  args: Resource
): { serves: string; owned: FormationActorOwned } | null => {
  const owned = getFormationModule(args)?.actorOwned;
  return args.serves !== null && owned ? { serves: args.serves, owned } : null;
};

const refused = (args: Resource & { serves: string; why: string }) => {
  const { serves, resourceType, logicalId } = args;
  log('refused: serves=%s logicalId=%s', serves, logicalId);
  return new DomainError(
    'ACTOR_MISMATCH',
    `This request serves actor ${serves}: ${resourceType} '${logicalId}' ${args.why}.`,
    { actor_id: serves, logical_id: logicalId, resource_type: resourceType }
  );
};

/** Whether a stored resource is the served actor's; one that is gone is anyone's. */
export const mayReachResource = async (
  args: Resource & { physicalResourceId: string }
): Promise<boolean> => {
  if (isClosed(args)) return false;
  const held = heldBy(args);
  if (!held) return true;
  const owner = await held.owned.ownerOf({
    id: args.physicalResourceId,
    serves: held.serves,
  });
  if (owner === undefined) return true;
  return mayRunForActor({ authority: { actor: held.serves }, actorId: owner });
};

/**
 * Whether the request may be told what a resource holds. One that has no
 * stored owner, being gone or never created, is of the actor it was declared
 * for, and of nobody the request serves when it was declared for none.
 */
export const mayReadResource = async (
  args: Resource & {
    physicalResourceId?: string | null;
    declaredActor: string | null;
  }
): Promise<boolean> => {
  if (isClosed(args)) return false;
  const held = heldBy(args);
  if (!held) return true;
  const { serves, owned } = held;
  const owner = args.physicalResourceId
    ? await owned.ownerOf({ id: args.physicalResourceId, serves })
    : undefined;
  return mayRunForActor({
    authority: { actor: serves },
    actorId:
      owner === undefined && owned.namesActor
        ? args.declaredActor
        : (owner ?? null),
  });
};

/** Refuses a stored resource of another actor, or of none. */
export const assertServedResource = async (
  args: Resource & { physicalResourceId: string }
): Promise<void> => {
  assertOpen(args);
  if (args.serves === null || (await mayReachResource(args))) return;
  const { serves } = args;
  throw refused({
    ...args,
    serves,
    why: 'belongs to another actor or to none',
  });
};

/**
 * A create names the served actor in `actor_id`; an update names no other. An
 * id not known yet is another's: the served actor exists before the deploy.
 */
export const assertServedDeclaration = async (
  args: Resource & { properties: Record<string, unknown>; creating: boolean }
): Promise<void> => {
  assertOpen(args);
  const held = heldBy(args);
  if (!held) return;
  held.owned.assertDeclarable?.(args.properties);
  if (!held.owned.namesActor) return;
  const named = args.properties.actor_id ?? null;
  if (named === null && !args.creating) return;
  const names = await mayRunForActor({
    authority: { actor: held.serves },
    actorId: typeof named === 'string' ? named : null,
  });
  if (names) return;
  throw refused({
    ...args,
    serves: held.serves,
    why: 'must name it in `actor_id`',
  });
};
