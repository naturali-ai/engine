import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { db } from 'src/db';
import { fieldsOf, fileReleaseQueue, listOf } from 'src/lib/fileRelease';
import { startQueueWorker, stopQueueWorker } from 'src/lib/queues';

import { query } from './channels/crashHarness';
import { startProcess } from './channels/crashWorkerProcess';
import { pollUntil } from './poll';

const exited = (child: ChildProcess): Promise<NodeJS.Signals | null> => {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(child.signalCode);
  }
  return new Promise((resolve) => {
    child.removeAllListeners('exit').once('exit', (_code, signal) => {
      resolve(signal);
    });
  });
};

/** Runs what `target` names in a process killed as its delete commits. */
export const killedDeleting = async (target: string): Promise<void> => {
  const child = await startProcess({
    script: path.join(__dirname, 'releaseCrashProcess.ts'),
    env: { RELEASE_CRASH_TARGET: target },
  });
  expect(await exited(child)).toBe('SIGKILL');
};

/** What another process finishes, its queued work made due. */
export const finishedByAnother = async (
  read: () => Promise<number>
): Promise<void> => {
  await query(`UPDATE queue_items SET available_at = 'epoch'`);
  startQueueWorker();
  try {
    await pollUntil({
      read,
      done: (left) => {
        return left === 0;
      },
    });
  } finally {
    await stopQueueWorker({ timeoutMs: 1000 });
  }
};

export const storedBytes = (storagePaths: string[]): number => {
  return storagePaths.filter((storagePath) => {
    return fs.existsSync(storagePath);
  }).length;
};

/** The list `field` of each queued release item of `kind`. */
export const queuedLists = async (args: {
  kind: string;
  field: string;
}): Promise<unknown[][]> => {
  const items = await db.QueueItem.findAll({
    where: { queue: fileReleaseQueue.name },
  });
  return items
    .map((item) => {
      return fieldsOf(item.payload);
    })
    .filter((payload) => {
      return payload.kind === args.kind;
    })
    .map((payload) => {
      return listOf(fieldsOf(payload.args)[args.field]);
    });
};
