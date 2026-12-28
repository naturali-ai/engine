import { findProjectPublicId } from '../projects';
import { assertKindUnchanged } from '../supervisionDeploy';
import {
  getSupervisionKind,
  publishSupervisionKind,
  validKind,
} from '../supervisionKinds';
import { defineFormationModule } from './defineFormationModule';
import { pushWriteCheckErrors } from './formationWriteCheck';

type Content = Parameters<typeof publishSupervisionKind>[0]['content'];

export const supervisionKindsFormationModule = defineFormationModule({
  resourceType: 'supervision_kind',
  resourceLabel: 'supervision kind',
  // A published version never changes: an update compares, a delete leaves it.
  authorization: {
    srnResourceType: 'supervision_kind',
    create: 'supervisions:PublishSupervisionKind',
    update: 'supervisions:GetSupervisionKind',
    delete: 'supervisions:GetSupervisionKind',
  },

  extraChecks: (args) => {
    if (args.properties.content === undefined) return;
    pushWriteCheckErrors({
      ...args,
      fields: ['content'],
      check: () => {
        validKind(args.properties.content as Content);
      },
    });
  },

  create: async ({ properties, projectId }) => {
    const { kind } = await publishSupervisionKind({
      projectId,
      projectPublicId: await findProjectPublicId({ id: projectId }),
      content: properties.content as Content,
    });
    return kind;
  },

  update: ({ properties, physicalResourceId }) => {
    return assertKindUnchanged({
      id: physicalResourceId,
      content: properties.content as Content,
    });
  },

  remove: () => {
    return Promise.resolve();
  },

  fetch: ({ physicalResourceId }) => {
    return getSupervisionKind({ id: physicalResourceId });
  },

  exactProperties: ['content'],
});
