import { createPlan, deletePlan, getPlan, updatePlan } from '../plans';
import { readGracePeriod, readPlanName, readPlanStates } from '../planShape';
import { defineFormationModule } from './defineFormationModule';
import { pushWriteCheckErrors } from './formationWriteCheck';

export const plansFormationModule = defineFormationModule({
  resourceType: 'plan',
  authorization: {
    srnResourceType: 'plan',
    create: 'plans:CreatePlan',
    update: 'plans:UpdatePlan',
    delete: 'plans:DeletePlan',
  },

  extraChecks: (args) => {
    const { name, grace_period_seconds, states } = args.properties;
    pushWriteCheckErrors({
      ...args,
      fields: ['name'],
      check: () => {
        if (name !== undefined) readPlanName(name);
      },
    });
    pushWriteCheckErrors({
      ...args,
      fields: ['grace_period_seconds'],
      check: () => {
        if (grace_period_seconds !== undefined) {
          readGracePeriod(grace_period_seconds);
        }
      },
    });
    pushWriteCheckErrors({
      ...args,
      fields: ['states'],
      check: () => {
        if (states !== undefined) readPlanStates({ states, every: true });
      },
    });
  },

  create: ({ properties, projectId, actor }) => {
    return createPlan({
      projectId,
      name: properties.name,
      gracePeriodSeconds: properties.grace_period_seconds,
      states: properties.states,
      writer: actor,
    });
  },

  update: async ({ properties, physicalResourceId, actor }) => {
    await updatePlan({
      id: physicalResourceId,
      name: properties.name,
      gracePeriodSeconds: properties.grace_period_seconds,
      states: properties.states,
      writer: actor,
    });
  },

  remove: ({ physicalResourceId }) => {
    return deletePlan({ id: physicalResourceId });
  },

  fetch: ({ physicalResourceId }) => {
    return getPlan({ id: physicalResourceId });
  },
});
