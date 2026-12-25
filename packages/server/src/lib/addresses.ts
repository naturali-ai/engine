import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { deleteActor } from './actorDeletion';
import { definitionOfIdentifier } from './addressIdentifiers';
import {
  actionAgentInclude,
  actionColumns,
  type ActionFields,
  actionOf,
  agentWarnings,
  type ChannelWarning,
  mergeAction,
  type NoAction,
  parseAction,
} from './channelActions';
import { eraseAddressConversations } from './channelErasure';
import { type Page, paginatedList } from './pagination';
import { registerResourceFieldMap } from './policyCompiler';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { makeResourceAccessor } from './resourceAccessor';
import { rowSrn } from './srnNames';
import { isUniqueViolation } from './uniqueViolation';
import { assertWriterHolds, startsOfRow, type Writer } from './writerRule';

const log = createDebug('naturali-engine:addresses');

registerResourceFieldMap({
  resourceType: 'address',
  publicIdColumn: { column: 'publicId' },
});

type AddressRow = InstanceType<(typeof db)['Address']> & {
  project?: InstanceType<(typeof db)['Project']>;
};

const addressIncludes = () => {
  return [
    { model: db.Project, as: 'project' },
    { model: db.Actor, as: 'actor', attributes: ['publicId'] },
    actionAgentInclude(),
  ];
};

export const addressRecords = makeResourceAccessor<AddressRow>({
  model: () => {
    return db.Address;
  },
  includes: addressIncludes,
  label: 'Address',
});

export type MappedAddress = (ActionFields | NoAction) & {
  id: string;
  srn: string;
  project_id: string;
  kind: string;
  identifier: string;
  display_name: string | null;
  actor_id: string | null;
  warnings: ChannelWarning[];
  last_message_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

const mapAddress = (row: AddressRow): MappedAddress => {
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'address', row }),
    project_id: row.project?.publicId ?? '',
    kind: row.kind,
    identifier: row.identifier,
    display_name: row.displayName,
    actor_id: row.actor?.publicId ?? null,
    ...actionOf(row),
    warnings: agentWarnings(row.agent),
    last_message_at: row.lastMessageAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

export type AddressBody = {
  displayName?: string | null;
  /** The person's own actor; `null` returns the address to a minted one. */
  actorId?: string | null;
  action: Partial<ActionFields> | Partial<NoAction>;
};

/** The project's actor a caller may bind, which no address or conversation minted. */
const bindableActor = async (args: {
  projectId: number;
  actorId: string;
  addressDbId?: number;
}): Promise<number> => {
  const actor = await db.Actor.findOne({
    where: { publicId: args.actorId, projectId: args.projectId },
    attributes: ['id'],
  });
  if (!actor) {
    throw new DomainError(
      'ACTOR_NOT_FOUND',
      `Actor '${args.actorId}' not found in this project.`
    );
  }
  const actorDbId = actor.id as number;
  const minted =
    (await db.Address.count({
      where: {
        actorId: actorDbId,
        actorBound: false,
        ...(args.addressDbId !== undefined && {
          id: { [Op.ne]: args.addressDbId },
        }),
      },
    })) +
    (await db.ChannelConversation.count({ where: { actorId: actorDbId } }));
  if (minted > 0) {
    throw new DomainError(
      'ACTOR_MINTED_FOR_ADDRESS',
      `Actor '${args.actorId}' was created for another address, which deletes it with its conversations.`
    );
  }
  return actorDbId;
};

/** The actor columns a write leaves; `undefined` changes nothing. */
const actorColumns = async (args: {
  projectId: number;
  actorId: string | null | undefined;
  row?: AddressRow;
}): Promise<{ actorId?: number | null; actorBound?: boolean }> => {
  if (args.actorId === undefined) return {};
  if (args.actorId === null) {
    return args.row?.actorBound ? { actorId: null, actorBound: false } : {};
  }
  const actorId = await bindableActor({
    projectId: args.projectId,
    actorId: args.actorId,
    addressDbId: args.row?.id,
  });
  return { actorId, actorBound: true };
};

/** The action columns a write leaves, its writer held to the agent they name. */
const addressActionColumns = async (args: {
  projectId: number;
  identifier: string;
  stored: ActionFields | NoAction;
  body: AddressBody['action'];
  writer: Writer;
}) => {
  const merged = mergeAction(args);
  const columns = await actionColumns({
    projectId: args.projectId,
    action:
      merged &&
      parseAction({
        definition: definitionOfIdentifier(args.identifier),
        body: merged,
      }),
  });
  await assertWriterHolds({
    carrier: 'channels',
    writer: args.writer,
    projectId: args.projectId,
    carried: { actions: await startsOfRow(columns) },
  });
  return columns;
};

const NO_STORED_ACTION = {
  agentId: null,
  agentPublicId: null,
  action: null,
};

const findByIdentifier = (args: { projectId: number; identifier: string }) => {
  return db.Address.findOne({ where: args, include: addressIncludes() });
};

/** `created: false` answers the address already there, unchanged. */
export const findOrCreateAddress = async (
  args: AddressBody & {
    projectId: number;
    identifier: string;
    writer: Writer;
  }
): Promise<{ address: MappedAddress; created: boolean }> => {
  const { identifier, projectId } = args;
  log('findOrCreateAddress: projectId=%d', projectId);
  const { kind } = definitionOfIdentifier(identifier);
  const existing = await findByIdentifier({ projectId, identifier });
  if (existing) return { address: mapAddress(existing), created: false };

  const columns = {
    ...(await actorColumns({ projectId, actorId: args.actorId })),
    ...(await addressActionColumns({
      ...args,
      stored: actionOf(NO_STORED_ACTION),
      body: args.action,
    })),
  };
  try {
    const row = await db.Address.create({
      projectId,
      identifier,
      kind,
      displayName: args.displayName ?? null,
      ...columns,
    });
    return {
      address: mapAddress(await addressRecords.reload(row)),
      created: true,
    };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const winner = await findByIdentifier({ projectId, identifier });
    if (!winner) throw error;
    return { address: mapAddress(winner), created: false };
  }
};

export const listAddresses = (args: {
  projectIds: ProjectScope;
  identifier?: string;
  actorId?: string;
  policyWhere?: Record<string, unknown>;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedAddress>> => {
  const { actorId, identifier, projectIds } = args;
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { projectIds, identifier, actorId },
    where: {
      ...projectScopeWhere({ projectIds }),
      ...(identifier !== undefined && { identifier }),
      ...(actorId !== undefined && { '$actor.public_id$': actorId }),
      ...args.policyWhere,
    },
    order: [['createdAt', 'DESC']],
    model: db.Address,
    query: ({ where, limit, order }) => {
      return db.Address.findAll({
        where,
        include: addressIncludes(),
        order,
        limit,
      });
    },
    map: mapAddress,
  });
};

export const getAddress = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<MappedAddress> => {
  return mapAddress(await addressRecords.getByPublicId(args));
};

type ActorHolder = Pick<AddressRow, 'actorBound' | 'actor'>;

/** The actor an address minted, which goes with its conversations. */
const mintedActorOf = (row: ActorHolder): string[] => {
  return row.actor && !row.actorBound ? [row.actor.publicId] : [];
};

const eraseConversations = async (args: {
  row: AddressRow;
  minted: string[];
}): Promise<void> => {
  const { mintedActors } = await eraseAddressConversations({
    id: args.row.id as number,
    publicId: args.row.publicId,
    projectId: args.row.projectId,
  });
  for (const id of new Set([...args.minted, ...mintedActors])) {
    await deleteActor({ id });
  }
};

/**
 * Giving the address another actor erases its conversations: what one person
 * said is never carried on as another.
 */
export const updateAddress = async (
  args: AddressBody & {
    id: string;
    projectIds?: number[];
    writer: Writer;
  }
): Promise<MappedAddress> => {
  log('updateAddress: id=%s', args.id);
  const row = await addressRecords.getByPublicId(args);
  const { projectId } = row;
  const actor = await actorColumns({ projectId, actorId: args.actorId, row });
  const action = await addressActionColumns({
    projectId,
    identifier: row.identifier,
    stored: actionOf(row),
    body: args.action,
    writer: args.writer,
  });
  const replaced = actor.actorId !== undefined && actor.actorId !== row.actorId;
  const minted = replaced ? mintedActorOf(row) : [];
  await row.update({
    ...actor,
    ...action,
    ...(args.displayName !== undefined && { displayName: args.displayName }),
  });
  if (replaced) await eraseConversations({ row, minted });
  return mapAddress(await addressRecords.reload(row));
};

export const deleteAddress = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<void> => {
  log('deleteAddress: id=%s', args.id);
  const row = await addressRecords.getByPublicId(args);
  const minted = mintedActorOf(row);
  // Cleared first: deleting the minted actor deletes the addresses naming it.
  await row.update({ actorId: null });
  await eraseConversations({ row, minted });
  await row.destroy();
};
