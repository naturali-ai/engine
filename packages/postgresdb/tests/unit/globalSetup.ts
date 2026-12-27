import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';

declare global {
  var naturaliEnginePostgresdbTestContainer:
    StartedPostgreSqlContainer | undefined;
}

/**
 * One PostgreSQL for the run; every suite creates databases of its own on it.
 * `TEST_DB_HOST` reuses a running server instead. Workers fork after this
 * returns, so they inherit the `TEST_DB_*` it writes.
 */
const globalSetup = async () => {
  if (process.env.TEST_DB_HOST) {
    return;
  }

  const { startTestPostgres } = await import('./testPostgres');
  const container = await startTestPostgres();

  globalThis.naturaliEnginePostgresdbTestContainer = container;

  process.env.TEST_DB_HOST = container.getHost();
  process.env.TEST_DB_PORT = String(container.getPort());
  process.env.TEST_DB_USERNAME = container.getUsername();
  process.env.TEST_DB_PASSWORD = container.getPassword();
};

export default globalSetup;
