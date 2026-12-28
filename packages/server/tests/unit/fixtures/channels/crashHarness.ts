import type { ChildProcess } from 'node:child_process';

import { db } from 'src/db';

import { killWorker, WORKER_NAME } from './crashWorkerProcess';

/**
 * What a crash test kills a worker with: a gate in the database that holds a
 * write for as long as it is closed.
 */

export const query = async (
  sql: string
): Promise<Record<string, unknown>[]> => {
  const [rows] = await db.sequelize.query(sql);
  return rows as Record<string, unknown>[];
};

/** Holds a write in the database for as long as the gate is closed. */
export const holdInsert = async (args: { table: string; when: string }) => {
  await query(
    `CREATE TRIGGER crash_hold BEFORE INSERT ON "${args.table}"
       FOR EACH ROW WHEN (${args.when}) EXECUTE FUNCTION crash_hold()`
  );
};

/** Holds the transaction of a write, once its rows are taken. */
export const holdAfter = async (args: {
  table: string;
  on: 'INSERT' | 'UPDATE' | 'DELETE';
}) => {
  await query(
    `CREATE TRIGGER crash_hold AFTER ${args.on} ON "${args.table}"
       FOR EACH ROW EXECUTE FUNCTION crash_hold()`
  );
};

/** Kills the worker, and the connections it held. */
export const kill = async (worker: ChildProcess): Promise<void> => {
  if (!(await killWorker(worker))) return;
  await query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = '${WORKER_NAME}'`
  );
};

/** The gate, open. */
export const createCrashGate = async (): Promise<void> => {
  await query(`CREATE TABLE crash_gate (closed boolean)`);
  await query(`INSERT INTO crash_gate VALUES (false)`);
  await query(`CREATE FUNCTION crash_hold() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      WHILE (SELECT closed FROM crash_gate) LOOP PERFORM pg_sleep(0.05); END LOOP;
      RETURN NEW;
    END $$`);
};

/** How many writes the closed gate holds. */
export const heldWrites = async (): Promise<number> => {
  const [{ held }] = await query(
    `SELECT count(*)::int AS held FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event = 'PgSleep'`
  );
  return Number(held);
};

export const closeGate = () => {
  return query('UPDATE crash_gate SET closed = true');
};

export const openGate = () => {
  return query('UPDATE crash_gate SET closed = false');
};

export const removeHolds = async (tables: string[]): Promise<void> => {
  for (const table of tables) {
    await query(`DROP TRIGGER crash_hold ON "${table}"`);
  }
};

/**
 * Lets lapse every lease the dead worker renews no more, and brings forward
 * what it put off. Long past, so it holds whatever clock the next worker reads.
 */
export const lapseLeases = async (): Promise<void> => {
  await query(
    `UPDATE queue_items SET lease_expires_at = 'epoch'
      WHERE claimed_at IS NOT NULL`
  );
  await query(`UPDATE queue_items SET available_at = 'epoch'`);
  await query(
    `UPDATE generations SET lease_expires_at = 'epoch'
      WHERE status = 'running'`
  );
  await query(
    `UPDATE sessions SET generating_at = 'epoch'
      WHERE generating_at IS NOT NULL`
  );
};
