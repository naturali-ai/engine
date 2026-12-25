/**
 * Whether a deploy writes a resource that exists: the one verdict the plan,
 * the apply and the authorization pre-flight take.
 */
import type { db } from 'src/db';

import { isCreateChange, seedResolvedNames } from './formationsApplyHelpers';
import {
  type DeployedResource,
  deployedResourceOf,
  propertyComparisonFor,
} from './formationsComparison';
import { deployedWorkingTemplate } from './formationsConditions';
import {
  buildDependencyGraph,
  collectRefAttrs,
  parseRefAttr,
  topologicalSort,
} from './formationsHelpers';
import { mergeWithPrevious } from './formationsProperties';
import {
  clearablePropertiesOf,
  getFormationModule,
  ownAppliedProperties,
} from './formationsRegistry';
import { resolveDeclaredProperties } from './formationsResolve';
import type { FormationTemplate, ResourceDeclaration } from './formationsTypes';

type ResourceRow = InstanceType<(typeof db)['FormationResource']>;

/** What the declaration, resolved, changes in what the last deploy applied. */
export const changeSinceLastApplied = (args: {
  resourceType: string;
  resolvedProperties: Record<string, unknown>;
  lastAppliedProperties: Record<string, unknown> | null | undefined;
  deployed: DeployedResource | undefined;
}): ReturnType<typeof mergeWithPrevious> & {
  lastApplied: Record<string, unknown>;
  comparison: ReturnType<typeof propertyComparisonFor>;
} => {
  const { resourceType, resolvedProperties } = args;
  const lastApplied = ownAppliedProperties({
    resourceType,
    lastApplied: args.lastAppliedProperties,
  });
  const comparison = propertyComparisonFor({
    declared: { type: resourceType, properties: resolvedProperties },
    deployed: args.deployed,
  });
  const merge = mergeWithPrevious({
    resolved: resolvedProperties,
    lastApplied,
    clearable: clearablePropertiesOf(resourceType),
    uncleared: 'keep',
    comparison,
  });
  return { ...merge, lastApplied, comparison };
};

const deletionPolicyChanges = (args: {
  existing: ResourceRow;
  decl: ResourceDeclaration;
}): boolean => {
  return (
    (args.existing.deletionPolicy ?? 'delete') !==
    (args.decl.deletion_policy ?? 'delete')
  );
};

/** Only an operator-registered type's update may answer with a replacement. */
const mayBeReplaced = (resourceType: string): boolean => {
  const authorization = getFormationModule({ resourceType })?.authorization;
  return !authorization || 'operatorRegistered' in authorization;
};

/**
 * Whether a value `decl` reads from another resource is known only once this
 * deploy writes that resource: its id when created or replaced, any attribute
 * when written at all.
 */
const readsAfterWrite = (args: {
  decl: ResourceDeclaration;
  dependencies: ReadonlySet<string>;
  template: FormationTemplate;
  resolvedIds: ReadonlyMap<string, string>;
  unchanged: ReadonlySet<string>;
}): boolean => {
  const attributesOf = new Set(
    collectRefAttrs(args.decl.properties).map((refAttr) => {
      return parseRefAttr(refAttr)?.logicalId;
    })
  );
  return [...args.dependencies].some((dependency) => {
    if (args.unchanged.has(dependency)) return false;
    return (
      attributesOf.has(dependency) ||
      !args.resolvedIds.has(dependency) ||
      mayBeReplaced(args.template.resources[dependency].type)
    );
  });
};

/**
 * The declared resources a deploy leaves as they are, resolved as the apply
 * resolves them. One whose outcome is not known before the apply is left out,
 * and so is one whose `deletion_policy` changes.
 */
export const findUnchangedResources = async (args: {
  formation: InstanceType<(typeof db)['Formation']>;
  template: FormationTemplate;
  parameters?: Record<string, string>;
  existingResources: ResourceRow[];
  projectPublicId: string;
}): Promise<ReadonlySet<string>> => {
  const { formation, projectPublicId } = args;
  const template = deployedWorkingTemplate({
    template: args.template,
    parameters: args.parameters,
    previous: formation.resolvedParameters,
    projectPublicId,
  });
  const existingMap = new Map(
    args.existingResources.map((resource) => {
      return [resource.logicalId, resource];
    })
  );
  const { resolvedIds, srnOf } = seedResolvedNames({
    existingMap,
    template,
    projectPublicId,
  });
  const graph = buildDependencyGraph(template, { dependsOn: false });
  const unchanged = new Set<string>();

  for (const logicalId of topologicalSort(graph) ?? []) {
    const decl = template.resources[logicalId];
    const existing = existingMap.get(logicalId);
    if (!existing || isCreateChange(existing)) continue;
    if (deletionPolicyChanges({ existing, decl })) continue;
    const dependencies = graph.get(logicalId) ?? new Set<string>();
    if (
      readsAfterWrite({ decl, dependencies, template, resolvedIds, unchanged })
    ) {
      continue;
    }
    // One that does not resolve is left for the apply to answer.
    const resolvedProperties = await resolveDeclaredProperties({
      properties: decl.properties,
      template,
      resolvedIds,
      srnOf,
      projectId: formation.projectId,
      unresolved: 'fail',
    }).catch(() => {
      return null;
    });
    if (resolvedProperties === null) continue;
    const { changed } = changeSinceLastApplied({
      resourceType: decl.type,
      resolvedProperties,
      lastAppliedProperties: existing.lastAppliedProperties,
      deployed: deployedResourceOf({
        formation,
        logicalId,
        physicalIds: resolvedIds,
        projectPublicId,
      }),
    });
    if (!changed) unchanged.add(logicalId);
  }
  return unchanged;
};
