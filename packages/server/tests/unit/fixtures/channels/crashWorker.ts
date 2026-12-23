/**
 * A worker of its own for `channelCrash.test.ts` to kill: the queues over the
 * test's database, and the fixture kinds in front of its provider.
 */
import { App } from '@ttoss/http-server';
import { initializeDatabase } from 'src/db';
import { startQueueWorker } from 'src/lib/queues';

import { registerFixtureKinds } from './fixtureKinds';
import { httpProvider } from './providerServer';

const start = async (): Promise<void> => {
  registerFixtureKinds(httpProvider(process.env.CRASH_PROVIDER_URL ?? ''));
  await initializeDatabase(new App());
  startQueueWorker();
  process.stdout.write('working\n');
};

void start();
