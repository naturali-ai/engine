import type { db } from 'src/db';

import { isCreateChange, seedResolvedNames } from './formationsApplyHelpers';
import { deployedWorkingTemplate } from './formationsConditions';
import {
  assertServedDeclaration,
  assertServedResource,
} from './formationServedActor';
import { normalizeDeclaredProperties } from './formationsProperties';
import { resolveDeclaredProperties } from './formationsResolve';
import type { FormationTemplate } from './formationsTypes';
import { findProjectPublicId } from './projects';

type ResourceRow = InstanceType<(typeof db)['FormationResource']>;

/** A deploy as it was asked for, before its conditions and parameters apply. */
export type DeploySource = {
  template: FormationTemplate;
  parameters?: Record<string, string>;
  /** The last successful deploy's `resolved_parameters`. */
  previous?: Record<string, string> | null;
};

/** Refuses a teardown, before it, for the first resource it may not reach. */
export const assertServedTeardown = async (args: {
  /** The actor the request serves; `null` when it serves none. */
  serves: string | null;
  resources: ResourceRow[];
}): Promise<void> => {
  for (const resource of args.resources) {
    if (isCreateChange(resource)) continue;
    await assertServedResource({
      serves: args.serves,
      logicalId: resource.logicalId,
      resourceType: resource.resourceType,
      physicalResourceId: resource.physicalResourceId!,
    });
  }
};

/**
 * Refuses a deploy, before it, for the first resource it may not write or
 * remove. One it leaves unchanged is neither written nor read.
 */
export const assertServedApply = async (args: {
  serves: string | null;
  source: DeploySource;
  existingResources: ResourceRow[];
  unchanged: ReadonlySet<string>;
  projectId: number;
}): Promise<void> => {
  const { serves, unchanged, projectId } = args;
  if (serves === null) return;
  await assertServedTeardown({
    serves,
    resources: args.existingResources.filter(({ logicalId }) => {
      return !unchanged.has(logicalId);
    }),
  });

  const projectPublicId = await findProjectPublicId({ id: projectId });
  const template = deployedWorkingTemplate({ ...args.source, projectPublicId });
  const existingMap = new Map(
    args.existingResources.map((resource) => {
      return [resource.logicalId, resource];
    })
  );
  const names = seedResolvedNames({ existingMap, template, projectPublicId });
  for (const [logicalId, decl] of Object.entries(template.resources)) {
    if (unchanged.has(logicalId)) continue;
    const properties = normalizeDeclaredProperties(decl.properties);
    const actor =
      properties.actor_id === undefined
        ? {}
        : await resolveDeclaredProperties({
            ...names,
            properties: { actor_id: properties.actor_id },
            template,
            projectId,
            unresolved: 'declared',
          });
    await assertServedDeclaration({
      serves,
      logicalId,
      resourceType: decl.type,
      properties: { ...properties, ...actor },
      creating: isCreateChange(existingMap.get(logicalId)),
    });
  }
};
