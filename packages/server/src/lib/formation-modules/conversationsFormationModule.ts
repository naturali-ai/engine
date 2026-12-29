import {
  CONVERSATION_STATUSES,
  createConversation,
  deleteConversation,
  getConversation,
  updateConversation,
} from '../conversations';
import { assertEnumField } from '../enumField';
import { lookupActorInternalId } from '../formationLookups';
import {
  toNullableString,
  toOptionalString,
} from '../resource-inputs/normalizers';
import { defineFormationModule } from './defineFormationModule';
import { pushWriteCheckErrors } from './formationWriteCheck';

export const conversationsFormationModule = defineFormationModule({
  resourceType: 'conversation',
  authorization: {
    srnResourceType: 'conversation',
    create: 'conversations:CreateConversation',
    update: 'conversations:UpdateConversation',
    delete: 'conversations:DeleteConversation',
  },

  actorOwned: {
    namesActor: true,
    ownerOf: async ({ id }) => {
      return (await getConversation({ id }))?.actor_id;
    },
  },

  extraChecks: (args) => {
    pushWriteCheckErrors({
      ...args,
      fields: ['status'],
      check: () => {
        assertEnumField({
          field: 'status',
          value: toOptionalString(args.properties.status),
          allowed: CONVERSATION_STATUSES,
        });
      },
    });
  },

  create: async ({ properties, projectId }) => {
    const actorPublicId = toNullableString(properties.actor_id);
    const actorId = actorPublicId
      ? await lookupActorInternalId({ publicId: actorPublicId, projectId })
      : null;

    return createConversation({
      projectId,
      name: toNullableString(properties.name),
      status: toOptionalString(properties.status) ?? undefined,
      actorId,
    });
  },

  update: async ({ properties, physicalResourceId, actor }) => {
    await updateConversation({
      id: physicalResourceId,
      name: toNullableString(properties.name),
      status: toOptionalString(properties.status) ?? undefined,
      embedAs: actor.author,
    });
  },

  remove: ({ physicalResourceId }) => {
    return deleteConversation({ id: physicalResourceId });
  },

  fetch: ({ physicalResourceId }) => {
    return getConversation({ id: physicalResourceId });
  },
});
