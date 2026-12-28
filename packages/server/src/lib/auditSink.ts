import type { AuditEntry, AuditSink } from '@ttoss/audit';
import createDebug from 'debug';
import { db } from 'src/db';
import { isPlainObject } from 'src/lib/plainObject';

import { type ActsFor, actsForColumns } from './actsFor';
import { auditEntryCreatedEvent } from './auditLog';
import type { Transaction } from './dbTransaction';
import { emitEvents, type NaturaliEngineEvent } from './eventBus';
import type { OnBehalfOf } from './onBehalfOf';

const log = createDebug('naturali-engine:audit');

type AuditEntryRow = InstanceType<(typeof db)['AuditEntry']>;

/** The writer that asserted an entry; null on an entry the engine recorded. */
export type AuditSource = { type: 'service'; name: string };

/**
 * The `audit_entries` columns `@ttoss/audit`'s entry has no field for. They
 * travel in its `metadata` under {@link AUDIT_COLUMNS_KEY}; every other
 * metadata key is the entry's `detail`.
 */
export type AuditColumns = {
  projectId: number | null;
  projectPublicId: string | null;
  /** The organization a service wrote the entry under; only with no project. */
  organizationId?: number | null;
  actsFor: ActsFor | null;
  onBehalfOf: OnBehalfOf | null;
  resourceSrn: string | null;
  resourcePathSrn: string | null;
  /** The resource's id when no `resource` names its type. */
  resourcePublicId: string | null;
  status: number | null;
  source: AuditSource | null;
};

export const AUDIT_COLUMNS_KEY = 'columns';

/** The metadata an engine entry is recorded with. */
export const auditMetadata = (args: {
  columns: AuditColumns;
  detail: Record<string, unknown> | null;
}): Record<string, unknown> => {
  return { ...args.detail, [AUDIT_COLUMNS_KEY]: args.columns };
};

const splitMetadata = (
  metadata: Record<string, unknown> | null
): {
  columns: Partial<AuditColumns>;
  detail: Record<string, unknown> | null;
} => {
  if (!metadata) return { columns: {}, detail: null };
  const { [AUDIT_COLUMNS_KEY]: columns, ...detail } = metadata;
  return {
    columns: isPlainObject(columns) ? (columns as Partial<AuditColumns>) : {},
    detail: Object.keys(detail).length > 0 ? detail : null,
  };
};

/**
 * What fits in its column: one entry that did not would refuse the batch it is
 * stored in, and the requests of everyone in it. A text is cut, and a name is
 * none: cut, it could be that of another.
 */
const MAX_LENGTH = 255;

const textOf = (text: string | null): string | null => {
  return text && text.slice(0, MAX_LENGTH);
};

const nameOf = (name: string | null | undefined): string | null => {
  return name && name.length <= MAX_LENGTH ? name : null;
};

const sourceColumns = (source: AuditSource | null) => {
  return { sourceType: source?.type ?? null, sourceName: source?.name ?? null };
};

const columnRow = (columns: Partial<AuditColumns>) => {
  return {
    ...actsForColumns(columns.actsFor ?? null),
    onBehalfOf: columns.onBehalfOf ?? null,
    projectId: columns.projectId ?? null,
    organizationId: columns.organizationId ?? null,
    resourceSrn: nameOf(columns.resourceSrn),
    resourcePathSrn: columns.resourcePathSrn ?? null,
    status: columns.status ?? null,
    ...sourceColumns(columns.source ?? null),
  };
};

export type AuditEntryValues = ReturnType<typeof toRow>;

const toRow = (entry: AuditEntry) => {
  const { columns, detail } = splitMetadata(entry.metadata);
  return {
    ...columnRow(columns),
    publicId: entry.id,
    createdAt: entry.occurredAt,
    action: entry.action.slice(0, MAX_LENGTH),
    outcome: entry.outcome,
    intentId: entry.intentId,
    principalType: entry.actor?.type ?? null,
    principalId: entry.actor?.id ?? null,
    resourceType: entry.resource?.type ?? null,
    resourcePublicId: nameOf(entry.resource?.id ?? columns.resourcePublicId),
    requestId: entry.requestId,
    ip: entry.ip,
    userAgent: textOf(entry.userAgent),
    detail,
  };
};

/** The ids in a column that still exist, and will until the transaction ends. */
const existing = async (args: {
  table: 'projects' | 'organizations';
  column: 'projectId' | 'organizationId';
  rows: AuditEntryValues[];
  transaction: Transaction;
}): Promise<Set<number | null>> => {
  const { table, column, rows, transaction } = args;
  const ids = new Set(
    rows.flatMap((row) => {
      return row[column] ?? [];
    })
  );
  if (ids.size === 0) return new Set();
  const [found] = await db.sequelize.query(
    `SELECT id FROM ${table} WHERE id IN (:ids) ORDER BY id FOR KEY SHARE`,
    { replacements: { ids: [...ids] }, transaction }
  );
  return new Set(
    (found as { id: number }[]).map(({ id }) => {
      return id;
    })
  );
};

/**
 * Inserts rows into `audit_entries` in one statement. A project or organization
 * deleted since is `null`, as its deletion leaves the entries it finds: its key
 * would refuse the whole batch.
 */
export const insertAuditEntries = async (args: {
  rows: AuditEntryValues[];
  transaction: Transaction;
}): Promise<AuditEntryRow[]> => {
  const { transaction } = args;
  const projects = await existing({
    ...args,
    table: 'projects',
    column: 'projectId',
  });
  const organizations = await existing({
    ...args,
    table: 'organizations',
    column: 'organizationId',
  });
  const rows = args.rows.map((row) => {
    const { projectId, organizationId } = row;
    return {
      ...row,
      projectId: projects.has(projectId) ? projectId : null,
      organizationId: organizations.has(organizationId) ? organizationId : null,
    };
  });
  return db.AuditEntry.bulkCreate(rows, { returning: true, transaction });
};

/**
 * Stores `@ttoss/audit` entries as `audit_entries` rows, a batch in one
 * statement, with the `audit_entries.created` event of each.
 */
export const createAuditEntrySink = (args: {
  /** Inserts the rows in one statement and answers them as stored. */
  insert: (args: {
    rows: AuditEntryValues[];
    transaction: Transaction;
  }) => Promise<AuditEntryRow[]>;
}): AuditSink => {
  return {
    write: async ({ entries }) => {
      if (entries.length === 0) return;
      await db.sequelize.transaction(async (transaction) => {
        const rows = await args.insert({
          rows: entries.map(toRow),
          transaction,
        });
        log('auditSink.write: stored=%d', rows.length);
        const events: NaturaliEngineEvent[] = [];
        for (const [index, row] of rows.entries()) {
          const event = await auditEntryCreatedEvent({
            entry: row,
            projectPublicId:
              splitMetadata(entries[index].metadata).columns.projectPublicId ??
              null,
            transaction,
          });
          if (event) events.push(event);
        }
        await emitEvents({ events, transaction });
      });
    },
  };
};
