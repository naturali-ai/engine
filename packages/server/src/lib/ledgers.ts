import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { readNullableMetadataBag } from './metadataBag';
import { paginatedList } from './pagination';
import { registerResourceFieldMap } from './policyCompiler';
import { projectScopeWhere } from './projectScope';
import { makeResourceAccessor } from './resourceAccessor';
import { rowSrn } from './srnNames';
import { isUniqueViolation } from './uniqueViolation';

const log = createDebug('naturali-engine:ledgers');

registerResourceFieldMap({
  resourceType: 'ledger',
  publicIdColumn: { column: 'publicId' },
});

export type LedgerRow = InstanceType<typeof db.Ledger> & {
  project?: InstanceType<typeof db.Project>;
};

const ledgerIncludes = () => {
  return [{ model: db.Project, as: 'project' }];
};

export const ledgers = makeResourceAccessor<LedgerRow>({
  model: () => {
    return db.Ledger;
  },
  includes: ledgerIncludes,
  label: 'Ledger',
});

const mapLedger = (row: LedgerRow) => {
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'ledger', row }),
    project_id: row.project?.publicId,
    name: row.name,
    unit: row.unit,
    scale: row.scale,
    description: row.description ?? null,
    metadata: row.metadata ?? undefined,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

export type MappedLedger = ReturnType<typeof mapLedger>;

/** The schema types every field; an empty string is the one value it admits. */
const readText = (args: { value: string; field: string }): string => {
  if (args.value.trim() === '') {
    throw new DomainError(
      'VALIDATION_FAILED',
      `${args.field} must not be empty.`,
      { field: args.field }
    );
  }
  return args.value;
};

const withNameConflict = async <T>(args: {
  name: string;
  write: () => Promise<T>;
}): Promise<T> => {
  try {
    return await args.write();
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    throw new DomainError(
      'NAME_CONFLICT',
      `A ledger named '${args.name}' already exists in this project.`,
      { name: args.name }
    );
  }
};

export const createLedger = async (args: {
  projectId: number;
  name: string;
  unit: string;
  scale: number;
  description?: string | null;
  metadata?: unknown;
}): Promise<MappedLedger> => {
  const name = readText({ value: args.name, field: 'name' });
  const fields = {
    projectId: args.projectId,
    name,
    unit: readText({ value: args.unit, field: 'unit' }),
    scale: args.scale,
    description: args.description ?? null,
    metadata: readNullableMetadataBag(args.metadata) ?? null,
  };
  log('createLedger: projectId=%d name=%s', args.projectId, name);
  const row = await withNameConflict({
    name,
    write: () => {
      return db.Ledger.create(fields);
    },
  });
  return mapLedger(await ledgers.reload(row));
};

export const listLedgers = async (args: {
  projectIds?: number[];
  limit?: number;
  cursor?: string;
}) => {
  const where = projectScopeWhere({ projectIds: args.projectIds });
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { projectIds: args.projectIds },
    where,
    order: [['createdAt', 'ASC']],
    model: db.Ledger,
    query: ({ where: pageWhere, limit, order }) => {
      return db.Ledger.findAll({
        where: pageWhere,
        include: ledgerIncludes(),
        order,
        limit,
      });
    },
    map: mapLedger,
  });
};

export const getLedger = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<MappedLedger> => {
  return mapLedger(await ledgers.getByPublicId(args));
};

/** `unit` and `scale` are not among the fields: every stored amount reads by them. */
export const updateLedger = async (args: {
  id: string;
  projectIds?: number[];
  name?: string;
  description?: string | null;
  metadata?: unknown;
}): Promise<MappedLedger> => {
  const row = await ledgers.getByPublicId(args);
  const updates: Record<string, unknown> = {};
  if (args.name !== undefined) {
    updates.name = readText({ value: args.name, field: 'name' });
  }
  if (args.description !== undefined) {
    updates.description = args.description;
  }
  const metadata = readNullableMetadataBag(args.metadata);
  if (metadata !== undefined) updates.metadata = metadata;
  await withNameConflict({
    name: String(updates.name ?? row.name),
    write: () => {
      return row.update(updates);
    },
  });
  return mapLedger(await ledgers.reload(row));
};

export const ledgerHasTransfers = (args: {
  noun: 'ledger' | 'account';
}): DomainError => {
  return new DomainError(
    'LEDGER_HAS_TRANSFERS',
    `The ${args.noun} holds transfers, which are never deleted.`
  );
};

/**
 * Refused once the ledger holds a transfer. The row lock waits out a transfer
 * in flight, whose insert holds a key-share lock on the ledger, and makes a
 * later one fail its foreign key instead of being cascaded away.
 */
export const deleteLedger = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<void> => {
  const found = await ledgers.getByPublicId(args);
  await db.sequelize.transaction(async (transaction) => {
    const row = await db.Ledger.findOne({
      where: { id: found.id },
      lock: transaction.LOCK.UPDATE,
      transaction,
    });
    if (!row) throw ledgers.notFound(args.id);
    const transfer = await db.LedgerTransfer.findOne({
      where: { ledgerId: row.id },
      attributes: ['id'],
      transaction,
    });
    if (transfer) throw ledgerHasTransfers({ noun: 'ledger' });
    await row.destroy({ transaction });
  });
};
