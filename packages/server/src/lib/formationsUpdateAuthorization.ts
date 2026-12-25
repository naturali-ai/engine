/** The authorization of `update-formation`, before the apply and during it. */
import type { db } from 'src/db';

import {
  assertResourceActionsAuthorized,
  type AssertUpdateAsked,
  buildDeclaredRequests,
  collectApplyAuthorizationRequests,
} from './formationsAuthorization';
import { findUnchangedResources } from './formationsChange';
import { applyFormationConditions } from './formationsConditions';
import type { FormationAuthorizer, FormationTemplate } from './formationsTypes';
import { findProjectPublicId } from './projects';

/**
 * Refuses an update whose caller lacks an action it performs. Returns the
 * check the apply makes before it writes: a resource taken for unchanged here
 * that turns out to change is asked then, so none is written unasked.
 */
export const authorizeFormationUpdate = async (args: {
  formation: InstanceType<(typeof db)['Formation']>;
  template: FormationTemplate;
  parameters?: Record<string, string>;
  existingResources: InstanceType<(typeof db)['FormationResource']>[];
  authorize: FormationAuthorizer;
}): Promise<AssertUpdateAsked> => {
  const { formation, authorize, existingResources } = args;
  const { template } = applyFormationConditions({
    template: args.template,
    parameters: args.parameters,
    previous: formation.resolvedParameters,
  });
  const unchanged = await findUnchangedResources({
    formation,
    template: args.template,
    parameters: args.parameters,
    existingResources,
    projectPublicId: await findProjectPublicId({ id: formation.projectId }),
  });
  await assertResourceActionsAuthorized({
    authorize,
    requests: await collectApplyAuthorizationRequests({
      template,
      existingResources,
      unchanged,
    }),
  });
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
