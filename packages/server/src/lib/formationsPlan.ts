import { db } from 'src/db';

import {
  collectApplyAuthorizationRequests,
  collectAuthorizationDenials,
} from './formationsAuthorization';
import { findUnchangedResources } from './formationsChange';
import { deployedResourceOf } from './formationsComparison';
import { applyFormationConditions } from './formationsConditions';
import { buildDependencyGraph, topologicalSort } from './formationsHelpers';
import { resolveTemplateValues } from './formationsParameters';
import {
  computeOrphanedPlanChanges,
  planResourceChange,
} from './formationsPlanHelpers';
import { findFormationResources } from './formationsResources';
import { redactPlanChanges } from './formationsSensitive';
import { storedTemplateErrors } from './formationsStoredTemplate';
import type {
  FormationAuthorizer,
  FormationTemplate,
  PlanChange,
  PlanResult,
} from './formationsTypes';

/** The formation a plan compares against, and what its ledger holds. */
const deployedStateOf = async (args: {
  projectId: number;
  formationId?: string;
}) => {
  const existingMap = new Map<string, string>();
  const lastAppliedMap = new Map<string, Record<string, unknown> | null>();
  const deployedFormation = args.formationId
    ? await db.Formation.findOne({
        where: { publicId: args.formationId, projectId: args.projectId },
      })
    : null;
  const existingResources = deployedFormation
    ? await findFormationResources({
        formationId: deployedFormation.id as number,
      })
    : [];
  for (const r of existingResources) {
    if (r.physicalResourceId)
      existingMap.set(r.logicalId, r.physicalResourceId);
    lastAppliedMap.set(
      r.logicalId,
      r.lastAppliedProperties as Record<string, unknown> | null
    );
  }
  return { existingMap, lastAppliedMap, existingResources, deployedFormation };
};

export const planFormation = async (args: {
  projectId: number;
  projectPublicId: string;
  template: FormationTemplate;
  formationId?: string;
  parameters?: Record<string, string>;
  authorize: FormationAuthorizer;
}): Promise<PlanResult> => {
  const { existingMap, lastAppliedMap, existingResources, deployedFormation } =
    await deployedStateOf(args);

  // What this deploy would apply: the resources its parameters hold true.
  const conditioned = applyFormationConditions({
    template: args.template,
    parameters: args.parameters,
    previous: deployedFormation?.resolvedParameters,
  });
  const template = conditioned.template;
  const graph = buildDependencyGraph(template);
  const sortedOrder = topologicalSort(graph) ?? [];
  const resolvedParams = resolveTemplateValues({
    template,
    provided: args.parameters,
    projectPublicId: args.projectPublicId,
  });
  const templateResourceKeys = new Set(Object.keys(template.resources));

  const changes: PlanChange[] = await Promise.all(
    sortedOrder.map((logicalId) => {
      return planResourceChange({
        logicalId,
        decl: template.resources[logicalId],
        template,
        physicalResourceId: existingMap.get(logicalId),
        projectId: args.projectId,
        resolvedParams,
        existingMap,
        templateResourceKeys,
        lastAppliedProperties: lastAppliedMap.get(logicalId),
        deployed: deployedFormation
          ? deployedResourceOf({
              formation: deployedFormation,
              logicalId,
              physicalIds: existingMap,
              projectPublicId: args.projectPublicId,
            })
          : undefined,
      });
    })
  );

  // Surface resources the ledger still tracks but the new template no longer
  // declares — they are about to be deleted on `update-formation` — so `plan`
  // and `update` agree on the same set of changes.
  const orphanedChanges = await computeOrphanedPlanChanges({
    templateResourceKeys,
    existingResources,
  });

  // A plan is read-only, so it *reports* what an apply would refuse rather than
  // becoming a refusal itself — naming every action at once beats an
  // apply that fails at resource seven and rolls the rest back.
  const unauthorizedActions = await collectAuthorizationDenials({
    authorize: args.authorize,
    requests: await collectApplyAuthorizationRequests({
      template,
      existingResources,
      unchanged: deployedFormation
        ? await findUnchangedResources({
            formation: deployedFormation,
            template: args.template,
            parameters: args.parameters,
            existingResources,
            projectPublicId: args.projectPublicId,
          })
        : new Set(),
    }),
  });

  const deployedTemplateErrors = storedTemplateErrors({
    template: deployedFormation?.template,
    projectPublicId: args.projectPublicId,
  });

  // Omitted rather than empty, so a plan a caller may fully apply carries no
  // field at all rather than an empty list to interpret.
  return {
    changes: redactPlanChanges({ changes: [...changes, ...orphanedChanges] }),
    ...(unauthorizedActions.length > 0 ? { unauthorizedActions } : {}),
    ...(deployedTemplateErrors.length > 0 ? { deployedTemplateErrors } : {}),
    ...(conditioned.leftOut.length > 0 ? { leftOut: conditioned.leftOut } : {}),
  };
};
