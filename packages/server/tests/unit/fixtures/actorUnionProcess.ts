/**
 * A process of its own for `actorUnionCrash.test.ts` to kill: it joins the
 * actors `UNION` names, or without one runs the queues.
 */
import { App } from '@ttoss/http-server';
import { initializeDatabase } from 'src/db';
import { uniteActors } from 'src/lib/actorUnion';
import { startQueueWorker } from 'src/lib/queues';

const start = async (): Promise<void> => {
  await initializeDatabase(new App());
  process.stdout.write('working\n');
  const { UNION } = process.env;
  if (UNION) await uniteActors(JSON.parse(UNION));
  else startQueueWorker();
};

void start();
