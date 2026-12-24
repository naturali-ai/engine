import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const NAME = '2026-12-24-playbook-lease-indexes-dropped';
const KEPT = [
  'playbook_executions_case_id_node_idx',
  'playbook_exports_case_id_node_idx',
];

const databases: string[] = [];
const clients: Sequelize[] = [];

const TABLES = ['playbook_executions', 'playbook_exports'].map((table) => {
  return `
  CREATE TABLE ${table} (
    id serial PRIMARY KEY,
    case_id integer NOT NULL,
    node varchar(255) NOT NULL,
    status varchar(255) NOT NULL,
    lease_expires_at timestamptz
  )`;
});

const LEASE_INDEXES = [
  'CREATE INDEX playbook_executions_status_lease_idx ON playbook_executions (status, lease_expires_at)',
  'CREATE INDEX playbook_exports_status_lease_idx ON playbook_exports (status, lease_expires_at)',
];

const KEPT_INDEXES = [
  'CREATE INDEX playbook_executions_case_id_node_idx ON playbook_executions (case_id, node, id)',
  'CREATE INDEX playbook_exports_case_id_node_idx ON playbook_exports (case_id, node, id)',
];

const database = async (args: { statements: string[] }) => {
  const name = `naturali_engine_migration_playbook_lease_indexes_${process.pid}_${databases.length}`;
  databases.push(name);
  const client = await createDatabase(name);
  clients.push(client);
  for (const statement of args.statements) await client.query(statement);
  return client;
};

const run = async (args: { client: Sequelize; dryRun?: boolean }) => {
  const lines: string[] = [];
  const runner = createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: (line) => {
      lines.push(line);
    },
  });
  const result = await runner.run({ names: [NAME], dryRun: args.dryRun });
  return { result, log: lines.join('\n') };
};

const indexesOf = async (client: Sequelize) => {
  const rows = await selectRows<{ name: string }>({
    client,
    sql: `SELECT indexname AS name FROM pg_indexes
           WHERE schemaname = 'public'
             AND tablename IN ('playbook_executions', 'playbook_exports')
             AND indexname NOT LIKE '%_pkey'
           ORDER BY indexname`,
  });
  return rows.map((row) => {
    return row.name;
  });
};

afterAll(async () => {
  for (const client of clients) await client.close();
  for (const name of databases) await dropDatabase(name);
});

describe(NAME, () => {
  test('drops the lease indexes, keeps the others and the columns, and a second run does nothing', async () => {
    const client = await database({
      statements: [...TABLES, ...LEASE_INDEXES, ...KEPT_INDEXES],
    });

    const first = await run({ client });
    expect(first.result.applied).toEqual([NAME]);
    expect(await indexesOf(client)).toEqual(KEPT);
    const columns = await selectRows<{ table: string }>({
      client,
      sql: `SELECT table_name AS table FROM information_schema.columns
             WHERE column_name = 'lease_expires_at' ORDER BY table_name`,
    });
    expect(columns).toEqual([
      { table: 'playbook_executions' },
      { table: 'playbook_exports' },
    ]);

    const second = await run({ client });
    expect(second.result.applied).toEqual([]);
  });

  test('a dry run reports each drop and drops nothing', async () => {
    const client = await database({
      statements: [...TABLES, ...LEASE_INDEXES, ...KEPT_INDEXES],
    });
    const before = await indexesOf(client);

    const { log } = await run({ client, dryRun: true });
    expect(log).toContain(
      'DROP INDEX CONCURRENTLY IF EXISTS "playbook_exports_status_lease_idx"'
    );
    expect(await indexesOf(client)).toEqual(before);
  });

  test('a database without them records it without running it', async () => {
    const client = await database({ statements: [...TABLES, ...KEPT_INDEXES] });

    const { result } = await run({ client });
    expect(result.detected).toEqual([NAME]);
    expect(await indexesOf(client)).toEqual(KEPT);
  });
});
