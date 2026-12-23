import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';

import { db } from 'src/db';

import { readTestDatabaseConnection } from '../../testDatabase';

/**
 * What a crash test kills a worker with: a gate in the database that holds a
 * write for as long as it is closed, and the worker in a process of its own.
 */

const SERVER_DIR = path.join(__dirname, '../../../..');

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

/** Names the worker's connections, so killing it cuts no other. */
const WORKER_NAME = 'crash_worker';

export const startWorker = async (args: {
  providerUrl: string;
}): Promise<ChildProcess> => {
  const connection = readTestDatabaseConnection();
  const [{ name }] = await query('SELECT current_database() AS name');
  const worker = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      path.join(SERVER_DIR, 'tests/unit/fixtures/channels/crashWorker.ts'),
    ],
    {
      cwd: SERVER_DIR,
      env: {
        ...process.env,
        TSX_TSCONFIG_PATH: path.join(SERVER_DIR, 'tests/tsconfig.json'),
        CHANNEL_WORKER_DISABLED: 'false',
        SESSION_TURN_WORKER_DISABLED: 'false',
        CRASH_PROVIDER_URL: args.providerUrl,
        PGAPPNAME: WORKER_NAME,
        DATABASE_HOST: connection.host,
        DATABASE_PORT: String(connection.port),
        DATABASE_NAME: String(name),
        DATABASE_USER: connection.username,
        DATABASE_PASSWORD: connection.password,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    }
  );
  await new Promise<void>((resolve, reject) => {
    worker.stdout?.once('data', () => {
      resolve();
    });
    worker.once('exit', (code) => {
      reject(new Error(`the worker exited with ${code}`));
    });
  });
  return worker;
};

/** Kills the worker, and the connections it held. */
export const kill = async (worker: ChildProcess): Promise<void> => {
  if (worker.exitCode !== null || worker.signalCode !== null) return;
  const gone = new Promise<void>((resolve) => {
    worker.removeAllListeners('exit').once('exit', () => {
      resolve();
    });
  });
  worker.kill('SIGKILL');
  await gone;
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
