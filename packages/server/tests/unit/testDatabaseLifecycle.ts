import { models } from '@naturali/engine-postgresdb';
import type { Sequelize } from '@ttoss/postgresdb';
import { initialize } from '@ttoss/postgresdb';
import { app } from 'src/app';
import { initializeDatabase } from 'src/db';
import { closeGenerationWakeup } from 'src/lib/generationWakeup';
import { flushPlaybookExecutions } from 'src/lib/playbookCascade';
import { stopQueueWorker } from 'src/lib/queue';

import {
  createTestDatabase,
  dropTestDatabase,
  readTemplateDatabase,
  readTestDatabaseConnection,
} from './testDatabase';

/** Bounds the wait for an item a test left blocked. */
const QUEUE_STOP_MS = 5000;

/**
 * Registers the per-file database lifecycle on the surrounding suite: clone the
 * template `globalSetup` built, initialize the app against the clone, and drop
 * it afterwards.
 *
 * Shared by the unit suite and the retrieval eval — both want exactly this
 * isolation, and a second copy of it would quietly drift from whichever one was
 * changed next.
 *
 * `onReady` hands the connection back rather than the helper exporting it: the
 * unit suite re-exports a live `sequelize` binding that many tests import, and
 * that binding has to stay in `setupTestsAfterEnv.ts` where they already read
 * it from.
 */
export const installTestDatabase = (args?: {
  onReady?: (sequelize: Sequelize) => void;
}) => {
  const connection = readTestDatabaseConnection();
  const template = readTemplateDatabase();
  let sequelize: Sequelize | undefined;
  let database: string | undefined;

  beforeAll(async () => {
    try {
      database = await createTestDatabase({ connection, template });

      const db = await initialize({
        models,
        logging: false,
        ...connection,
        database,
      });

      await initializeDatabase(app);

      sequelize = db.sequelize;
      args?.onReady?.(db.sequelize);
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('Error during database initialization:', error);
      throw error;
    }
  });

  afterAll(async () => {
    // A cascade or a queue drain a request started may still be running; let it
    // finish before its connection goes.
    await flushPlaybookExecutions();
    await stopQueueWorker({ timeoutMs: QUEUE_STOP_MS });
    await closeGenerationWakeup();
    await sequelize?.close();

    if (database) {
      await dropTestDatabase({ connection, database });
    }
  });
};
