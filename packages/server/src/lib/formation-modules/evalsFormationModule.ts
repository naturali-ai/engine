import { validateCriteria } from '../evaluationCriteria';
import { createEval, deleteEval, getEval, updateEval } from '../evaluations';
import {
  validateEvidence,
  validateGroupBy,
  validatePassThreshold,
} from '../evaluationValidation';
import {
  toNullableArray,
  toNullableNumber,
  toOptionalString,
} from '../resource-inputs/normalizers';
import { defineFormationModule } from './defineFormationModule';
import { pushWriteCheckErrors } from './formationWriteCheck';

export const evalsFormationModule = defineFormationModule({
  resourceType: 'eval',
  authorization: {
    srnResourceType: 'eval',
    create: 'evaluations:CreateEval',
    update: 'evaluations:UpdateEval',
    delete: 'evaluations:DeleteEval',
  },

  extraChecks: (args) => {
    const { properties } = args;
    pushWriteCheckErrors({
      ...args,
      fields: ['pass_threshold'],
      check: () => {
        return validatePassThreshold(properties.pass_threshold);
      },
    });
    pushWriteCheckErrors({
      ...args,
      fields: ['group_by'],
      check: () => {
        return validateGroupBy(properties.group_by);
      },
    });
    pushWriteCheckErrors({
      ...args,
      fields: ['evidence', 'group_by'],
      check: () => {
        return validateEvidence({
          evidence: properties.evidence,
          groupBy:
            typeof properties.group_by === 'string'
              ? properties.group_by
              : null,
        });
      },
    });
    pushWriteCheckErrors({
      ...args,
      fields: ['criteria', 'scorers'],
      check: () => {
        return validateCriteria({
          criteria: properties.criteria,
          scorers: properties.scorers,
        });
      },
    });
  },

  create: ({ properties, projectId, actor }) => {
    return createEval({
      projectId,
      writer: actor,
      name: properties.name,
      agentId: properties.agent_id,
      datasetId: properties.dataset_id,
      scorers: properties.scorers,
      passThreshold: properties.pass_threshold,
      groupBy: properties.group_by,
      policyIds: toNullableArray<string>(properties.policy_ids),
      evidence: properties.evidence,
      claim: properties.claim,
      criteria: properties.criteria,
    });
  },

  update: ({ properties, physicalResourceId, actor }) => {
    return updateEval({
      id: physicalResourceId,
      writer: actor,
      name: toOptionalString(properties.name),
      agentId: toOptionalString(properties.agent_id),
      datasetId: toOptionalString(properties.dataset_id),
      scorers: properties.scorers,
      // Distinguish "omitted" from an explicit null: omitting `pass_threshold`
      // leaves the eval's gate alone, declaring `null` removes it.
      passThreshold:
        properties.pass_threshold === undefined
          ? undefined
          : toNullableNumber(properties.pass_threshold),
      groupBy: properties.group_by,
      policyIds: toNullableArray<string>(properties.policy_ids) ?? undefined,
      evidence: properties.evidence,
      claim: properties.claim,
      criteria: properties.criteria,
    });
  },

  remove: ({ physicalResourceId }) => {
    return deleteEval({ id: physicalResourceId });
  },

  fetch: ({ physicalResourceId }) => {
    return getEval({ id: physicalResourceId });
  },
});
