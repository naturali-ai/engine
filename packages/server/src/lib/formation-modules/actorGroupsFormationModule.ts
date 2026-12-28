import {
  createActorGroup,
  deleteActorGroup,
  getActorGroup,
  updateActorGroup,
} from '../actorGroups';
import { toNullableArray } from '../resource-inputs/normalizers';
import { defineFormationModule } from './defineFormationModule';

/** Members are runtime data, so a template declares none. */
export const actorGroupsFormationModule = defineFormationModule({
  resourceType: 'actor_group',
  authorization: {
    srnResourceType: 'actor_group',
    create: 'actor-groups:CreateActorGroup',
    update: 'actor-groups:UpdateActorGroup',
    delete: 'actor-groups:DeleteActorGroup',
  },

  create: ({ properties, projectId, actor }) => {
    return createActorGroup({
      projectId,
      name: properties.name,
      policyIds: toNullableArray<string>(properties.policy_ids),
      memberPolicyIds: toNullableArray<string>(properties.member_policy_ids),
      founder: null,
      writer: actor,
    });
  },

  update: async ({ properties, physicalResourceId, actor }) => {
    await updateActorGroup({
      id: physicalResourceId,
      name: properties.name,
      policyIds: toNullableArray<string>(properties.policy_ids) ?? null,
      memberPolicyIds:
        toNullableArray<string>(properties.member_policy_ids) ?? null,
      writer: actor,
    });
  },

  remove: ({ physicalResourceId }) => {
    return deleteActorGroup({ id: physicalResourceId });
  },

  fetch: ({ physicalResourceId }) => {
    return getActorGroup({ id: physicalResourceId });
  },
});
