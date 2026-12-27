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
 * What a caller wrote, cut to its column: one entry that did not fit would
 * refuse the batch it is stored in, and the requests of everyone in it.
 */
const fitted = (text: string | null | undefined): string | null => {
  return text?.slice(0, 255) ?? null;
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
    resourceSrn: fitted(columns.resourceSrn),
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
    action: entry.action.slice(0, 255),
    outcome: entry.outcome,
    intentId: entry.intentId,
    principalType: entry.actor?.type ?? null,
    principalId: entry.actor?.id ?? null,
    resourceType: entry.resource?.type ?? null,
    resourcePublicId: fitted(entry.resource?.id ?? columns.resourcePublicId),
    requestId: entry.requestId,
    ip: entry.ip,
    userAgent: fitted(entry.userAgent),
    detail,
  };
};

/** Inserts rows into `audit_entries` in one statement. */
export const insertAuditEntries = (args: {
  rows: AuditEntryValues[];
  transaction: Transaction;
}): Promise<AuditEntryRow[]> => {
  return db.AuditEntry.bulkCreate(args.rows, {
    returning: true,
    transaction: args.transaction,
  });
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
