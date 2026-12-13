import {
  createPlaybook,
  deletePlaybook,
  findPlaybookDeletionBlocker,
  getPlaybook,
  updatePlaybook,
} from '../playbooks';
import { validatePlaybookDefinition } from '../playbookValidation';
import {
  parsePlaybookDefinition,
  throwPlaybookDefinitionProblems,
} from '../playbookWire';
import {
  toNullableArray,
  toNullableString,
  toOptionalBoolean,
  toOptionalString,
} from '../resource-inputs/normalizers';
import { defineFormationModule } from './defineFormationModule';
import { pushWriteCheckErrors } from './formationWriteCheck';

export const playbooksFormationModule = defineFormationModule({
  resourceType: 'playbook',
  authorization: {
    srnResourceType: 'playbook',
    create: 'playbooks:CreatePlaybook',
    update: 'playbooks:UpdatePlaybook',
    delete: 'playbooks:DeletePlaybook',
  },

  // The definition's shape and graph, as its create checks them; its upstreams
  // and executors are read from the project at apply.
  extraChecks: (args) => {
    if (args.properties.definition === undefined) return;
    pushWriteCheckErrors({
      ...args,
      fields: ['definition'],
      check: () => {
        throwPlaybookDefinitionProblems(
          validatePlaybookDefinition({
            definition: parsePlaybookDefinition({
              definition: args.properties.definition,
            }),
          })
        );
      },
    });
  },

  create: ({ properties, projectId, actor }) => {
    return createPlaybook({
      projectId,
      name: properties.name,
      description: toNullableString(properties.description),
      definition: properties.definition,
      policyIds: toNullableArray<string>(properties.policy_ids),
      autoUpgrade: toOptionalBoolean(properties.auto_upgrade),
      createdBy: actor.author,
      writer: actor,
    });
  },

  update: ({ properties, physicalResourceId, actor }) => {
    return updatePlaybook({
      id: physicalResourceId,
      name: toOptionalString(properties.name),
      description: toNullableString(properties.description),
      definition: properties.definition,
      policyIds: toNullableArray<string>(properties.policy_ids),
      autoUpgrade: toOptionalBoolean(properties.auto_upgrade),
      createdBy: actor.author,
      writer: actor,
    });
  },

  remove: ({ physicalResourceId }) => {
    return deletePlaybook({ id: physicalResourceId });
  },

  deletionBlocker: ({ physicalResourceId }) => {
    return findPlaybookDeletionBlocker({ id: physicalResourceId });
  },

  fetch: ({ physicalResourceId }) => {
    return getPlaybook({ id: physicalResourceId });
  },
});
