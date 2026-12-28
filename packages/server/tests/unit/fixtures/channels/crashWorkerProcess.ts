import { type ChildProcess, spawn } from 'node:child_process';
import path from 'node:path';

import { db } from 'src/db';

import { readTestDatabaseConnection } from '../../testDatabase';

const SERVER_DIR = path.join(__dirname, '../../../..');

/** Names the worker's connections, so killing it cuts no other. */
export const WORKER_NAME = 'crash_worker';

/** A script in a process of its own, over this test's database. */
export const startProcess = async (args: {
  script: string;
  env: Record<string, string>;
}): Promise<ChildProcess> => {
  const connection = readTestDatabaseConnection();
  const worker = spawn(process.execPath, ['--import', 'tsx', args.script], {
    cwd: SERVER_DIR,
    env: {
      ...process.env,
      TSX_TSCONFIG_PATH: path.join(SERVER_DIR, 'tests/tsconfig.json'),
      PGAPPNAME: WORKER_NAME,
      DATABASE_HOST: connection.host,
      DATABASE_PORT: String(connection.port),
      DATABASE_NAME: db.sequelize.getDatabaseName(),
      DATABASE_USER: connection.username,
      DATABASE_PASSWORD: connection.password,
      ...args.env,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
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

/** The queues' worker (`crashWorker.ts`). */
export const startWorker = (args: {
  providerUrl: string;
}): Promise<ChildProcess> => {
  return startProcess({
    script: path.join(__dirname, 'crashWorker.ts'),
    env: {
      CHANNEL_WORKER_DISABLED: 'false',
      SESSION_TURN_WORKER_DISABLED: 'false',
      CRASH_PROVIDER_URL: args.providerUrl,
    },
  });
};

/** Kills the worker with no cleanup; whether it was running. */
export const killWorker = async (worker: ChildProcess): Promise<boolean> => {
  if (worker.exitCode !== null || worker.signalCode !== null) return false;
  const gone = new Promise<void>((resolve) => {
    worker.removeAllListeners('exit').once('exit', () => {
      resolve();
    });
  });
  worker.kill('SIGKILL');
  await gone;
  return true;
};
