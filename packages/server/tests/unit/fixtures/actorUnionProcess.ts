/**
 * A process of its own for `actorUnionCrash.test.ts` to kill: it joins the
 * actors `UNION` names, or without one runs the queues.
 */
import { App } from '@ttoss/http-server';
import { db, initializeDatabase } from 'src/db';
import { uniteActors } from 'src/lib/actorUnion';
import type { Transaction } from 'src/lib/dbTransaction';
import { startQueueWorker } from 'src/lib/queues';

const start = async (): Promise<void> => {
  await initializeDatabase(new App());
  process.stdout.write('working\n');
  const { UNION } = process.env;
  if (!UNION) return startQueueWorker();
  await db.sequelize.transaction((transaction: Transaction) => {
    return uniteActors({ ...JSON.parse(UNION), transaction });
  });
};

void start();
