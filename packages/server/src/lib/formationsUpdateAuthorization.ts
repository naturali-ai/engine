/** The authorization of a formation's apply, before it and during it. */
import type { db } from 'src/db';

import {
  assertResourceActionsAuthorized,
  type AssertUpdateAsked,
  buildDeclaredRequests,
  collectApplyAuthorizationRequests,
} from './formationsAuthorization';
import { findUnchangedResources } from './formationsChange';
import { applyFormationConditions } from './formationsConditions';
import {
  assertServedApply,
  type DeploySource,
} from './formationsServedPreflight';
import type { FormationAuthorizer, FormationTemplate } from './formationsTypes';
import { findProjectPublicId } from './projects';

type Asked = {
  authorize: FormationAuthorizer;
  source: DeploySource;
  projectId: number;
  existingResources: InstanceType<(typeof db)['FormationResource']>[];
  unchanged: ReadonlySet<string>;
};

/**
 * Asks everything an apply performs, before it. Returns the check the apply
 * makes before it writes: a resource taken for unchanged here that turns out
 * to change is asked then, so none is written unasked.
 */
export const authorizeFormationApply = async (
  args: Asked
): Promise<AssertUpdateAsked> => {
  const { authorize, existingResources, unchanged } = args;
  const { template } = applyFormationConditions(args.source);
  await assertResourceActionsAuthorized({
    authorize,
    requests: await collectApplyAuthorizationRequests({ ...args, template }),
  });
  await assertServedApply({ ...args, serves: authorize.serves });
  return async (logicalId) => {
    if (!unchanged.has(logicalId)) return;
    await assertResourceActionsAuthorized({
      authorize,
      requests: await buildDeclaredRequests({
        logicalId,
        decl: template.resources[logicalId],
        existing: existingResources.find((resource) => {
          return resource.logicalId === logicalId;
        }),
        unchanged: false,
      }),
    });
  };
};

/** Refuses an update whose caller lacks an action it performs. */
export const authorizeFormationUpdate = async (args: {
  formation: InstanceType<(typeof db)['Formation']>;
  template: FormationTemplate;
  parameters?: Record<string, string>;
  existingResources: InstanceType<(typeof db)['FormationResource']>[];
  authorize: FormationAuthorizer;
}): Promise<AssertUpdateAsked> => {
  const { formation, existingResources } = args;
  return authorizeFormationApply({
    authorize: args.authorize,
    source: {
      template: args.template,
      parameters: args.parameters,
      previous: formation.resolvedParameters,
    },
    projectId: formation.projectId,
    existingResources,
    unchanged: await findUnchangedResources({
      formation,
      template: args.template,
      parameters: args.parameters,
      existingResources,
      projectPublicId: await findProjectPublicId({ id: formation.projectId }),
    }),
  });
};
