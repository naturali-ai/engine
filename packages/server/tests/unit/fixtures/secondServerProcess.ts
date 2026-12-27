import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { db as testedDb } from 'src/db';

type LoadedServer = {
  app: { callback: () => http.RequestListener };
  close: () => Promise<void>;
};

/** Where the app under test keeps this file's database. */
const connectionOf = () => {
  const { host, port, database, username, password } =
    testedDb.sequelize.config;
  return {
    host,
    port: Number(port),
    database,
    username,
    password: password ?? undefined,
  };
};

const load = async (): Promise<LoadedServer> => {
  let loaded: LoadedServer | undefined;
  await jest.isolateModulesAsync(async () => {
    const { initialize } = await import('@ttoss/postgresdb');
    const { models } = await import('@naturali/engine-postgresdb');
    await initialize({ models, logging: false, ...connectionOf() });
    const { app } = await import('src/app');
    const { db, initializeDatabase } = await import('src/db');
    const { closeGenerationWakeup } = await import('src/lib/generationWakeup');
    const { stopQueueWorker } = await import('src/lib/queue');
    await initializeDatabase(app);
    loaded = {
      app,
      close: async () => {
        await stopQueueWorker({ timeoutMs: 5000 });
        await closeGenerationWakeup();
        await db?.sequelize.close();
      },
    };
  });
  if (!loaded) throw new Error('The second server did not load.');
  return loaded;
};

/**
 * A second server over the same database that shares no module state with the
 * app under test, as another process of the deployment would not.
 */
export const startSecondServerProcess = async () => {
  const { app, close } = await load();
  const server = http.createServer(app.callback());
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      await close();
    },
  };
};
