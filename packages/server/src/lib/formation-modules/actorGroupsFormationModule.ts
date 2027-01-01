import { findActorGroupMembership } from '../actorGroupContext';
import {
  actorGroups,
  createActorGroup,
  deleteActorGroup,
  findActorGroupDeletionBlocker,
  getActorGroup,
  refuseGroupPolicies,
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

  actorOwned: {
    namesActor: false,
    ownerOf: async ({ id, serves }) => {
      const membership = await findActorGroupMembership({
        group: id,
        actor: serves,
      });
      if (membership?.groupRole === 'admin') return serves;
      return (await actorGroups.findScope({ id })) ? null : undefined;
    },
    assertDeclarable: refuseGroupPolicies,
  },

  create: ({ properties, projectId, actor }) => {
    return createActorGroup({
      projectId,
      name: properties.name,
      policyIds: toNullableArray<string>(properties.policy_ids),
      memberPolicyIds: toNullableArray<string>(properties.member_policy_ids),
      founder: actor.serves,
      writer: actor,
    });
  },

  update: async ({ properties, physicalResourceId, actor }) => {
    // The policies are the app's: a served actor's deploy leaves them as set.
    const undeclared = actor.serves === null ? null : undefined;
    await updateActorGroup({
      id: physicalResourceId,
      name: properties.name,
      policyIds: toNullableArray<string>(properties.policy_ids) ?? undeclared,
      memberPolicyIds:
        toNullableArray<string>(properties.member_policy_ids) ?? undeclared,
      writer: actor,
    });
  },

  remove: ({ physicalResourceId }) => {
    return deleteActorGroup({ id: physicalResourceId });
  },

  deletionBlocker: ({ physicalResourceId }) => {
    return findActorGroupDeletionBlocker({ id: physicalResourceId });
  },

  fetch: ({ physicalResourceId }) => {
    return getActorGroup({ id: physicalResourceId });
  },
});
