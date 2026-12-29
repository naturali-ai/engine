import type { db } from 'src/db';

import {
  isOrphanedResource,
  isResourceAlreadyGone,
  markResourceDeleted,
} from './formationsApplyHelpers';
import type { CleanupFailure } from './formationsApplyUpdate';
import { applyDeleteResource } from './formationsResourceHandlers';
import {
  buildFormationError,
  type FormationActor,
  type FormationEvent,
  formationFailure,
  type FormationTemplate,
} from './formationsTypes';

type ResourceRow = InstanceType<(typeof db)['FormationResource']>;

/**
 * Deletes every resource the template no longer declares. A refused delete
 * leaves the resource on the formation as `failed`, and is returned so the
 * deploy's `error` names it; the next deploy tries again.
 */
export const handleOrphanedDeletes = async (args: {
  template: FormationTemplate;
  existingResources: ResourceRow[];
  projectId: number;
  actor: FormationActor;
  events: FormationEvent[];
}): Promise<CleanupFailure[]> => {
  const { template, existingResources, events } = args;
  const declaredLogicalIds = new Set(Object.keys(template.resources));
  const toDelete = existingResources.filter((resource) => {
    return isOrphanedResource({ resource, declaredLogicalIds });
  });
  const failures: CleanupFailure[] = [];
  for (const resource of toDelete) {
    const { physicalResourceId } = resource;
    try {
      // A row whose create never succeeded has nothing to delete upstream.
      if (physicalResourceId && resource.deletionPolicy !== 'retain') {
        await applyDeleteResource({
          resourceType: resource.resourceType,
          physicalResourceId,
          createdHere: false,
          projectId: args.projectId,
          actor: args.actor,
          logicalId: resource.logicalId,
          resourceKey: resource.publicId,
        });
      }
      await markResourceDeleted({ resource, events });
    } catch (error) {
      if (isResourceAlreadyGone(error)) {
        await markResourceDeleted({ resource, events });
        continue;
      }
      const failure = formationFailure(error);
      await resource.update({ status: 'failed' });
      events.push({
        timestamp: new Date().toISOString(),
        logicalId: resource.logicalId,
        resourceType: resource.resourceType,
        action: 'delete',
        status: 'failed',
        physicalResourceId: physicalResourceId ?? undefined,
        error: failure,
      });
      failures.push({
        logical_id: resource.logicalId,
        resource_type: resource.resourceType,
        physical_resource_id: physicalResourceId ?? '',
        error: failure,
      });
    }
  }
  return failures;
};

const named = (failures: CleanupFailure[]): string => {
  return failures
    .map((failure) => {
      return `${failure.physical_resource_id} (${failure.logical_id})`;
    })
    .join(', ');
};

/**
 * The error a completed deploy still carries: a removed resource it could not
 * delete, or a replaced one it could not dispose of. Either is still live, so
 * `completed` with a null `error` would hide it.
 */
export const buildCompletedDeployError = (args: {
  removalFailures: CleanupFailure[];
  cleanupFailures: CleanupFailure[];
}) => {
  const { removalFailures, cleanupFailures } = args;
  if (removalFailures.length > 0) {
    return buildFormationError({
      code: 'FORMATION_REMOVED_RESOURCE_NOT_DELETED',
      message: `The deploy succeeded, but ${String(removalFailures.length)} resource(s) removed from the template could not be deleted and are still live: ${named(removalFailures)}. They stay on the formation as \`failed\` and are deleted again on the next deploy; resolve what refused the delete, or declare them again with \`deletion_policy: retain\` and remove them.`,
      meta: {
        failures: removalFailures,
        ...(cleanupFailures.length > 0
          ? { cleanup_failures: cleanupFailures }
          : {}),
      },
    });
  }
  if (cleanupFailures.length > 0) {
    return buildFormationError({
      code: 'FORMATION_REPLACE_CLEANUP_FAILED',
      message: `The deploy succeeded, but ${String(cleanupFailures.length)} replaced resource(s) could not be deleted and are still live: ${named(cleanupFailures)}. They stay on the formation as pending cleanup and are retried on the next deploy or teardown.`,
      meta: { failures: cleanupFailures },
    });
  }
  return null;
};
