// expand-contract: 2026-12-24-sealed-credential-columns
import { CLEAR_CREDENTIAL_COLUMNS } from '@naturali/engine-postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { loggableError } from './loggableError';
import { sealValue } from './queuedSecrets';
import { createScheduler } from './scheduler';

const log = createDebug('naturali-engine:clear-column-sealing');

const BATCH = 500;

/** Postgres `undefined_column`: the contract dropped the clear column. */
const UNDEFINED_COLUMN = '42703';

const isClearRow = (row: unknown): row is { id: number; clear: string } => {
  return (
    typeof row === 'object' &&
    row !== null &&
    'id' in row &&
    typeof row.id === 'number' &&
    'clear' in row &&
    typeof row.clear === 'string'
  );
};

const errorCode = (error: unknown): unknown => {
  if (typeof error !== 'object' || error === null) return undefined;
  const parent = 'parent' in error ? error.parent : undefined;
  return typeof parent === 'object' && parent !== null && 'code' in parent
    ? parent.code
    : undefined;
};

const rowCount = (metadata: unknown): number => {
  return typeof metadata === 'object' &&
    metadata !== null &&
    'rowCount' in metadata &&
    typeof metadata.rowCount === 'number'
    ? metadata.rowCount
    : 0;
};

/**
 * Seals one batch of a table's clear values, answering how many it read and
 * sealed. The write names the value it read, so one rewritten since is left
 * for the next tick; writing the sealed column clears the clear one (the
 * expand's trigger).
 */
const sealBatch = async (args: {
  table: string;
  column: string;
}): Promise<{ read: number; sealed: number }> => {
  const [rows] = await db.sequelize.query(
    `SELECT id, ${args.column}::text AS clear FROM ${args.table}
      WHERE ${args.column} IS NOT NULL ORDER BY id LIMIT ${BATCH}`
  );
  let sealed = 0;
  for (const row of rows.filter(isClearRow)) {
    const value: unknown = JSON.parse(row.clear);
    const [, metadata] = await db.sequelize.query(
      `UPDATE ${args.table} SET ${args.column}_sealed = :sealed
        WHERE id = :id AND ${args.column}::text = :clear`,
      {
        replacements: {
          sealed: value === null ? null : sealValue(value),
          id: row.id,
          clear: row.clear,
        },
      }
    );
    sealed += rowCount(metadata);
  }
  return { read: rows.length, sealed };
};

/**
 * Seals every clear credential value a release writing the clear columns left,
 * returning how many it sealed. A table whose clear column is gone is done.
 */
export const sealClearColumns = async (): Promise<number> => {
  let total = 0;
  for (const pair of CLEAR_CREDENTIAL_COLUMNS) {
    try {
      for (let more = true; more;) {
        const batch = await sealBatch(pair);
        total += batch.sealed;
        more = batch.read === BATCH && batch.sealed > 0;
      }
    } catch (error) {
      if (errorCode(error) !== UNDEFINED_COLUMN) throw error;
    }
  }
  log('sealClearColumns: sealed=%d', total);
  return total;
};

const scheduler = createScheduler({
  log,
  defaultIntervalMs: 60 * 60 * 1000,
  sweeps: [
    async () => {
      try {
        return await sealClearColumns();
      } catch (error) {
        log('sealClearColumns failed %o', loggableError(error));
        return 0;
      }
    },
  ],
});

export const startClearColumnSealingScheduler = scheduler.start;
