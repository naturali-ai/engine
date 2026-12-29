import { DomainError } from '../errors';
import {
  assertServedDeclaration,
  assertServedResource,
} from './formationServedActor';
import { normalizeDeclaredProperties } from './formationsProperties';
import { getFormationModule } from './formationsRegistry';
import type {
  FormationActingPrincipal,
  FormationActor,
  FormationResourceContext,
  UpdateOutcome,
} from './formationsTypes';
import type { StoredError } from './storedError';
import { stampFormationSystemTags } from './systemTagInheritance';

// The write half of the module-dispatch seam. The pipelines already normalize
// upstream; normalizing again here is idempotent and makes the guarantee hold
// for any caller, so no module has to remember.

/**
 * The module a write dispatches to. Template validation admits only registered
 * types, so the type that reaches a create or update is always registered; a
 * delete reads its type from the ledger, which can name one the registry no
 * longer holds.
 */
const requireFormationModule = (args: {
  resourceType: string;
  operation: 'create' | 'update' | 'delete';
}) => {
  const formationModule = getFormationModule({
    resourceType: args.resourceType,
  });
  if (!formationModule) {
    throw new DomainError(
      'FORMATION_RESOURCE_TYPE_UNREGISTERED',
      `Unsupported resource type for ${args.operation}: ${args.resourceType}`,
      { resource_type: args.resourceType }
    );
  }
  return formationModule;
};

// ── Public API ────────────────────────────────────────────────────────────

/**
 * `resourceKey` (the ledger row) is required: every resource a write creates
 * takes its formation's operator system tags (`stampFormationSystemTags`).
 */
export type ApplyArgs = {
  resourceType: string;
  resolvedProperties: Record<string, unknown>;
} & FormationResourceContext & {
    resourceKey: string;
  } & FormationActingPrincipal;

export const applyCreateResource = async (args: ApplyArgs): Promise<string> => {
  const formationModule = requireFormationModule({
    resourceType: args.resourceType,
    operation: 'create',
  });
  const properties = normalizeDeclaredProperties(args.resolvedProperties);
  await assertServedDeclaration({
    ...args,
    serves: args.actor.serves,
    properties,
    creating: true,
  });
  const physicalResourceId = await formationModule.create({
    properties,
    projectId: args.projectId,
    actor: args.actor,
    logicalId: args.logicalId,
    resourceKey: args.resourceKey,
  });
  await stampFormationSystemTags({
    resourceKey: args.resourceKey,
    resourceType: args.resourceType,
    physicalResourceId,
  });
  return physicalResourceId;
};

/** A replacement is a create: it takes the formation's system tags too. */
export const applyUpdateResource = async (
  args: ApplyArgs & { physicalResourceId: string }
): Promise<UpdateOutcome | void> => {
  const formationModule = requireFormationModule({
    resourceType: args.resourceType,
    operation: 'update',
  });
  const properties = normalizeDeclaredProperties(args.resolvedProperties);
  const { serves } = args.actor;
  await assertServedResource({ ...args, serves });
  await assertServedDeclaration({
    ...args,
    serves,
    properties,
    creating: false,
  });
  const outcome = await formationModule.update({
    physicalResourceId: args.physicalResourceId,
    properties,
    projectId: args.projectId,
    actor: args.actor,
    logicalId: args.logicalId,
    resourceKey: args.resourceKey,
  });
  if (outcome) {
    await stampFormationSystemTags({
      resourceKey: args.resourceKey,
      resourceType: args.resourceType,
      physicalResourceId: outcome.replacedWithPhysicalResourceId,
    });
  }
  return outcome;
};

/**
 * Asks a resource type why deleting it would refuse, before anything is deleted.
 *
 * Answers `null` — "no predictable refusal" — for an unregistered type, a type
 * that declares no blocker, and a blocker that could not be evaluated at all. A
 * resource deleted out of band is the common last case: the lookup throws
 * "not found", which is not a refusal but the delete's own already-gone path.
 *
 * Swallowing rather than propagating is the deliberate contract. The pre-flight
 * exists only to report refusals it is sure of; the delete attempt stays
 * authoritative, so a pre-flight that cannot answer must never be the thing that
 * fails a teardown which would otherwise have succeeded.
 */
export const findResourceDeletionBlocker = async (args: {
  resourceType: string;
  physicalResourceId: string;
  alsoDeleting: ReadonlySet<string>;
  sender: FormationActor['sender'];
}): Promise<StoredError | null> => {
  const formationModule = getFormationModule({
    resourceType: args.resourceType,
  });
  if (!formationModule?.findDeletionBlocker) return null;
  try {
    return await formationModule.findDeletionBlocker({
      physicalResourceId: args.physicalResourceId,
      alsoDeleting: args.alsoDeleting,
      sender: args.sender,
    });
  } catch {
    return null;
  }
};

export const applyDeleteResource = async (
  args: {
    resourceType: string;
    physicalResourceId: string;
    /** The deploy unwinds its own create, which it may whoever it serves. */
    createdHere: boolean;
  } & FormationResourceContext &
    FormationActingPrincipal
): Promise<void> => {
  const formationModule = requireFormationModule({
    resourceType: args.resourceType,
    operation: 'delete',
  });
  if (!args.createdHere) {
    await assertServedResource({ ...args, serves: args.actor.serves });
  }
  return formationModule.delete({
    physicalResourceId: args.physicalResourceId,
    projectId: args.projectId,
    actor: args.actor,
    logicalId: args.logicalId,
    resourceKey: args.resourceKey,
  });
};
