import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import { findActor } from './actorResolution';
import type { Transaction } from './dbTransaction';
import { paginatedList } from './pagination';
import { projectScopeWhere } from './projectScope';
import { makeResourceAccessor } from './resourceAccessor';
import { rowSrn } from './srnNames';
import type { OwnStoredError } from './storedError';
import {
  type ActiveSubscriptions,
  assertNoBlocker,
  findRenewalBlocker,
} from './subscriptionRenewals';
import { assertWriterHolds, type Writer } from './writerRule';

const log = createDebug('naturali-engine:actorGroups');

export type ActorGroupRow = InstanceType<typeof db.ActorGroup> & {
  project: InstanceType<typeof db.Project>;
};

const groupIncludes = () => {
  return [{ model: db.Project, as: 'project' }];
};

export const actorGroups = makeResourceAccessor<ActorGroupRow>({
  model: () => {
    return db.ActorGroup;
  },
  includes: groupIncludes,
  label: 'Actor group',
});

const mapActorGroup = (row: ActorGroupRow) => {
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'actor_group', row }),
    project_id: row.project.publicId,
    name: row.name,
    policy_ids: row.policyIds,
    member_policy_ids: row.memberPolicyIds,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

export type MappedActorGroup = ReturnType<typeof mapActorGroup>;

const readName = (name: unknown): string => {
  if (typeof name !== 'string' || !name.trim()) {
    throw new DomainError('VALIDATION_FAILED', 'name must not be empty.', {
      field: 'name',
    });
  }
  return name;
};

const POLICY_FIELDS = ['policy_ids', 'member_policy_ids'] as const;

/**
 * Refuses a request serving an actor that names a group's policies: the app
 * decides what each role may do.
 */
export const refuseGroupPolicies = (
  written: Partial<Record<(typeof POLICY_FIELDS)[number], unknown>>
): void => {
  const field = POLICY_FIELDS.find((name) => {
    return written[name] !== undefined;
  });
  if (field === undefined) return;
  throw new DomainError(
    'ACTOR_GROUP_POLICIES_FORBIDDEN',
    `A request serving an actor cannot set ${field} of an actor group.`,
    { field }
  );
};

/** One of the group's lists after the write, whose policies its writer holds. */
const heldPolicyIds = async (args: {
  writer: Writer;
  projectId: number;
  field: 'policy_ids' | 'member_policy_ids';
  policyIds?: string[] | null;
}): Promise<string[]> => {
  const policies = await assertWriterHolds({
    carrier: 'actorGroups',
    writer: args.writer,
    projectId: args.projectId,
    carried: { policyIds: args.policyIds, field: args.field },
  });
  return policies.map((policy) => {
    return policy.publicId;
  });
};

/** `founder` is the actor the group starts with, as its admin. */
export const createActorGroup = async (args: {
  projectId: number;
  name: unknown;
  policyIds?: string[] | null;
  memberPolicyIds?: string[] | null;
  founder: string | null;
  writer: Writer;
}): Promise<MappedActorGroup> => {
  log('createActorGroup: projectId=%d', args.projectId);
  const name = readName(args.name);
  const policyIds = await heldPolicyIds({ ...args, field: 'policy_ids' });
  const memberPolicyIds = await heldPolicyIds({
    ...args,
    field: 'member_policy_ids',
    policyIds: args.memberPolicyIds,
  });
  const founder = args.founder
    ? await findActor({
        where: { publicId: args.founder, projectId: args.projectId },
        attributes: ['id', 'publicId'],
      })
    : null;
  if (args.founder && !founder) {
    throw notFound({ noun: 'Actor', id: args.founder });
  }
  const row = await db.sequelize.transaction(
    async (transaction: Transaction) => {
      const created = await db.ActorGroup.create(
        { projectId: args.projectId, name, policyIds, memberPolicyIds },
        { transaction }
      );
      if (founder) {
        await db.ActorGroupMember.create(
          {
            actorGroupId: created.id,
            actorId: founder.id,
            actorPublicId: founder.publicId,
            role: 'admin',
          },
          { transaction }
        );
      }
      return created;
    }
  );
  log('createActorGroup: created id=%s', row.publicId);
  return mapActorGroup(await actorGroups.reload(row));
};

export const getActorGroup = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<MappedActorGroup> => {
  return mapActorGroup(await actorGroups.getByPublicId(args));
};

/** The internal ids of the groups the actor is a member of. */
export const actorGroupIdsOf = async (args: {
  actorId: string;
}): Promise<number[]> => {
  const memberships = await db.ActorGroupMember.findAll({
    where: { actorPublicId: args.actorId },
    attributes: ['actorGroupId'],
  });
  return memberships.map((membership) => {
    return membership.actorGroupId;
  });
};

/** The groups in scope, or those `actorId` is a member of. */
export const listActorGroups = async (args: {
  projectIds?: number[];
  actorId?: string;
  limit?: number;
  cursor?: string;
}) => {
  const memberOf = args.actorId
    ? await actorGroupIdsOf({ actorId: args.actorId })
    : null;
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { projectIds: args.projectIds, actorId: args.actorId },
    where: {
      ...projectScopeWhere({ projectIds: args.projectIds }),
      ...(memberOf ? { id: { [Op.in]: memberOf } } : {}),
    },
    order: [['createdAt', 'ASC']],
    model: db.ActorGroup,
    query: ({ where, limit, order }) => {
      return db.ActorGroup.findAll({
        where,
        include: groupIncludes(),
        order,
        limit,
      }) as Promise<ActorGroupRow[]>;
    },
    map: mapActorGroup,
  });
};

/** A `null` list clears it; an absent one stays. */
export const updateActorGroup = async (args: {
  id: string;
  projectIds?: number[];
  name?: unknown;
  policyIds?: string[] | null;
  memberPolicyIds?: string[] | null;
  writer: Writer;
}): Promise<MappedActorGroup> => {
  log('updateActorGroup: id=%s', args.id);
  const row = await actorGroups.getByPublicId(args);
  const { writer } = args;
  const { projectId } = row;
  await row.update({
    ...(args.name === undefined ? {} : { name: readName(args.name) }),
    ...(args.policyIds === undefined
      ? {}
      : {
          policyIds: await heldPolicyIds({
            writer,
            projectId,
            field: 'policy_ids',
            policyIds: args.policyIds,
          }),
        }),
    ...(args.memberPolicyIds === undefined
      ? {}
      : {
          memberPolicyIds: await heldPolicyIds({
            writer,
            projectId,
            field: 'member_policy_ids',
            policyIds: args.memberPolicyIds,
          }),
        }),
  });
  return mapActorGroup(await actorGroups.reload(row));
};

/** Why deleting the group is refused, `null` when it is not. */
export const findActorGroupDeletionBlocker = async (args: {
  id: string;
}): Promise<OwnStoredError | null> => {
  const row = await actorGroups.findByPublicId({ id: args.id });
  return row
    ? findRenewalBlocker({
        label: `Actor group '${args.id}'`,
        subscriber: { actorGroupDbId: row.id as number },
      })
    : null;
};

/** Work naming the group is refused from then on: nobody is its member. */
export const deleteActorGroup = async (args: {
  id: string;
  projectIds?: number[];
  activeSubscriptions?: ActiveSubscriptions;
}): Promise<void> => {
  const { id, projectIds, activeSubscriptions } = args;
  log('deleteActorGroup: id=%s', id);
  const row = await actorGroups.getByPublicId({ id, projectIds });
  if (activeSubscriptions !== 'delete') {
    assertNoBlocker(await findActorGroupDeletionBlocker({ id }));
  }
  await row.destroy();
};
