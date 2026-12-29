import createDebug from 'debug';

import { db } from '../db';
import { findActor } from './actorResolution';
import { bindableActor } from './addressActor';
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
import { detachAddress } from './channelErasure';
import type { Transaction } from './dbTransaction';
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

export const listAddresses = async (args: {
  projectIds: ProjectScope;
  identifier?: string;
  actorId?: string;
  policyWhere?: Record<string, unknown>;
  limit?: number;
  cursor?: string;
}): Promise<Page<MappedAddress>> => {
  const { identifier, projectIds } = args;
  const { actorId } = args;
  const actor =
    actorId === undefined
      ? null
      : await findActor({ where: { publicId: actorId }, attributes: ['id'] });
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { projectIds, identifier, actorId },
    where: {
      ...projectScopeWhere({ projectIds }),
      ...(identifier !== undefined && { identifier }),
      ...(actorId !== undefined && { actorId: actor?.id ?? null }),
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

/** The actor an address speaks as; `null` when it has none or no such address. */
export const findAddressActorId = async (args: {
  id: string;
}): Promise<string | null> => {
  const row = await addressRecords.findByPublicId(args);
  return row?.actor?.publicId ?? null;
};

/** The address as nothing else changes it until the transaction ends. */
const lockAddress = (args: {
  row: AddressRow;
  transaction: Transaction;
}): Promise<AddressRow> => {
  const { row, transaction } = args;
  return db.Address.findByPk(row.id as number, {
    transaction,
    lock: transaction.LOCK.NO_KEY_UPDATE,
    rejectOnEmpty: true,
  });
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
  await db.sequelize.transaction(async (transaction: Transaction) => {
    if (actor.actorId) {
      // Before the address, the order a link takes them in.
      await db.Actor.findByPk(actor.actorId, {
        transaction,
        lock: transaction.LOCK.KEY_SHARE,
      });
    }
    const address = await lockAddress({ row, transaction });
    if (actor.actorId !== undefined && actor.actorId !== address.actorId) {
      await detachAddress({ address, transaction });
    }
    await address.update(
      {
        ...actor,
        ...action,
        ...(args.displayName !== undefined && {
          displayName: args.displayName,
        }),
      },
      { transaction }
    );
  });
  return mapAddress(await addressRecords.reload(row));
};

export const deleteAddress = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<void> => {
  log('deleteAddress: id=%s', args.id);
  const row = await addressRecords.getByPublicId(args);
  await db.sequelize.transaction(async (transaction: Transaction) => {
    const address = await lockAddress({ row, transaction });
    await detachAddress({ address, transaction });
    await address.destroy({ transaction });
  });
};
