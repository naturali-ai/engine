import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import { ACTOR_GROUP_ROLES } from './actorGroupContext';
import { actorGroups } from './actorGroups';
import { currentActorId, findActor } from './actorResolution';
import { assertEnumField } from './enumField';
import { paginatedList } from './pagination';

const log = createDebug('naturali-engine:actorGroupMembers');

type MemberRow = InstanceType<typeof db.ActorGroupMember>;

const mapMember = (args: { group: string; row: MemberRow }) => {
  const { group, row } = args;
  return {
    actor_group_id: group,
    actor_id: row.actorPublicId,
    role: row.role,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

export const listActorGroupMembers = async (args: {
  id: string;
  projectIds?: number[];
  limit?: number;
  cursor?: string;
}) => {
  const group = await actorGroups.getByPublicId(args);
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { actorGroupId: group.publicId },
    where: { actorGroupId: group.id },
    order: [['createdAt', 'ASC']],
    tiebreak: ['actorPublicId'],
    model: db.ActorGroupMember,
    query: ({ where, limit, order }) => {
      return db.ActorGroupMember.findAll({ where, limit, order });
    },
    map: (row) => {
      return mapMember({ group: group.publicId, row });
    },
  });
};

/** Adds the actor with the role, or changes the role it has. */
export const putActorGroupMember = async (args: {
  id: string;
  projectIds?: number[];
  actorId: string;
  role: unknown;
}) => {
  log('putActorGroupMember: group=%s actor=%s', args.id, args.actorId);
  const role = assertEnumField({
    field: 'role',
    value: args.role ?? null,
    allowed: ACTOR_GROUP_ROLES,
  });
  const group = await actorGroups.getByPublicId(args);
  const actor = await findActor({
    where: { publicId: args.actorId, projectId: group.projectId },
    attributes: ['id', 'publicId'],
  });
  if (!actor) {
    throw new DomainError(
      'ACTOR_NOT_FOUND',
      `Actor '${args.actorId}' not found.`
    );
  }
  const [row] = await db.ActorGroupMember.upsert(
    {
      actorGroupId: group.id,
      actorId: actor.id,
      actorPublicId: actor.publicId,
      role,
    },
    { conflictFields: ['actor_group_id', 'actor_id'], returning: true }
  );
  return mapMember({ group: group.publicId, row });
};

/** From then on the actor's calls in the group's context are refused. */
export const removeActorGroupMember = async (args: {
  id: string;
  projectIds?: number[];
  actorId: string;
}): Promise<void> => {
  log('removeActorGroupMember: group=%s actor=%s', args.id, args.actorId);
  const group = await actorGroups.getByPublicId(args);
  const removed = await db.ActorGroupMember.destroy({
    where: {
      actorGroupId: group.id,
      actorPublicId: await currentActorId(args.actorId),
    },
  });
  if (removed === 0) {
    throw notFound({ noun: 'Actor group member', id: args.actorId });
  }
};
