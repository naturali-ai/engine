import { db } from 'src/db';

import { seedResolvedNames } from './formationsApplyHelpers';
import {
  collectApplyAuthorizationRequests,
  collectAuthorizationDenials,
} from './formationsAuthorization';
import { findUnchangedResources } from './formationsChange';
import { deployedResourceOf } from './formationsComparison';
import { applyFormationConditions } from './formationsConditions';
import { formationMask, maskPlan } from './formationServedView';
import { buildDependencyGraph, topologicalSort } from './formationsHelpers';
import { resolveTemplateValues } from './formationsParameters';
import {
  computeOrphanedPlanChanges,
  planResourceChange,
} from './formationsPlanHelpers';
import { findFormationResources } from './formationsResources';
import { redactPlanChanges } from './formationsSensitive';
import { assertServedApply } from './formationsServedPreflight';
import { storedTemplateErrors } from './formationsStoredTemplate';
import type {
  FormationActor,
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

/** Each declared resource's change, resolved as the apply resolves it. */
const planDeclaredChanges = (args: {
  projectId: number;
  projectPublicId: string;
  template: FormationTemplate;
  parameters?: Record<string, string>;
  state: Awaited<ReturnType<typeof deployedStateOf>>;
  serves: string | null;
}): Promise<PlanChange[]> => {
  const { template, projectPublicId } = args;
  const { existingMap, lastAppliedMap, deployedFormation } = args.state;
  const templateResourceKeys = new Set(Object.keys(template.resources));
  const resolvedParams = resolveTemplateValues({
    template,
    provided: args.parameters,
    projectPublicId,
  });
  const { resolvedIds, srnOf } = seedResolvedNames({
    existingMap: new Map(
      args.state.existingResources.map((resource) => {
        return [resource.logicalId, resource];
      })
    ),
    template,
    projectPublicId,
  });
  return Promise.all(
    (topologicalSort(buildDependencyGraph(template)) ?? []).map((logicalId) => {
      return planResourceChange({
        logicalId,
        decl: template.resources[logicalId],
        template,
        physicalResourceId: existingMap.get(logicalId),
        projectId: args.projectId,
        serves: args.serves,
        resolvedParams,
        resolvedIds,
        srnOf,
        templateResourceKeys,
        lastAppliedProperties: lastAppliedMap.get(logicalId),
        deployed: deployedFormation
          ? deployedResourceOf({
              formation: deployedFormation,
              logicalId,
              physicalIds: existingMap,
              projectPublicId,
            })
          : undefined,
      });
    })
  );
};

const maskPlanOf = async (
  args: Pick<
    Awaited<ReturnType<typeof deployedStateOf>>,
    'deployedFormation' | 'existingResources'
  > & { plan: PlanResult; serves: string | null }
): Promise<PlanResult> => {
  const { deployedFormation, existingResources, plan, serves } = args;
  const mask = await formationMask({
    serves,
    template: (deployedFormation?.template ?? null) as FormationTemplate | null,
    resources: existingResources,
    resolvedParameters: deployedFormation?.resolvedParameters ?? null,
  });
  return maskPlan({ mask, plan });
};

export const planFormation = async (args: {
  projectId: number;
  projectPublicId: string;
  template: FormationTemplate;
  formationId?: string;
  parameters?: Record<string, string>;
  authorize: FormationAuthorizer;
  sender: FormationActor['sender'];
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
  const templateResourceKeys = new Set(Object.keys(template.resources));
  const unchanged = deployedFormation
    ? await findUnchangedResources({
        formation: deployedFormation,
        template: args.template,
        parameters: args.parameters,
        existingResources,
        projectPublicId: args.projectPublicId,
      })
    : new Set<string>();
  const { serves } = args.authorize;
  await assertServedApply({
    ...args,
    serves,
    source: {
      template: args.template,
      parameters: args.parameters,
      previous: deployedFormation?.resolvedParameters,
    },
    existingResources,
    unchanged,
  });
  const changes = await planDeclaredChanges({
    ...args,
    template,
    serves,
    state: {
      existingMap,
      lastAppliedMap,
      existingResources,
      deployedFormation,
    },
  });

  // A plan is read-only, so it *reports* what an apply would refuse rather than
  // becoming a refusal itself — naming every action at once beats an
  // apply that fails at resource seven and rolls the rest back.
  const unauthorizedActions = await collectAuthorizationDenials({
    authorize: args.authorize,
    requests: await collectApplyAuthorizationRequests({
      template,
      existingResources,
      unchanged,
    }),
  });

  // Surface resources the ledger still tracks but the new template no longer
  // declares — they are about to be deleted on `update-formation` — so `plan`
  // and `update` agree on the same set of changes.
  const orphanedChanges = await computeOrphanedPlanChanges({
    templateResourceKeys,
    existingResources,
    sender: args.sender,
    denied: new Set(
      unauthorizedActions.map(({ logicalId }) => {
        return logicalId;
      })
    ),
  });

  const deployedTemplateErrors = storedTemplateErrors({
    template: deployedFormation?.template,
    projectPublicId: args.projectPublicId,
  });

  // Omitted rather than empty, so a plan a caller may fully apply carries no
  // field at all rather than an empty list to interpret.
  const plan: PlanResult = {
    changes: redactPlanChanges({ changes: [...changes, ...orphanedChanges] }),
    ...(unauthorizedActions.length > 0 ? { unauthorizedActions } : {}),
    ...(deployedTemplateErrors.length > 0 ? { deployedTemplateErrors } : {}),
    ...(conditioned.leftOut.length > 0 ? { leftOut: conditioned.leftOut } : {}),
  };
  return maskPlanOf({ plan, serves, deployedFormation, existingResources });
};
