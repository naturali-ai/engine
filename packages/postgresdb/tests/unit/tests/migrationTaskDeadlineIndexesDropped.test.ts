import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const NAME = '2026-12-24-task-deadline-indexes-dropped';
const KEPT = 'tasks_project_id_status_entered_state_at_idx';

const databases: string[] = [];
const clients: Sequelize[] = [];

const TABLE = `
  CREATE TABLE tasks (
    id serial PRIMARY KEY,
    project_id integer NOT NULL,
    status varchar(255) NOT NULL,
    entered_state_at timestamptz NOT NULL DEFAULT now(),
    stall_deadline_at timestamptz,
    hold_until timestamptz
  )`;

const DEADLINE_INDEXES = [
  'CREATE INDEX tasks_status_stall_deadline_at_idx ON tasks (status, stall_deadline_at)',
  'CREATE INDEX tasks_status_stall_deadline_at ON tasks (status, stall_deadline_at)',
  'CREATE INDEX tasks_status_hold_until_idx ON tasks (status, hold_until)',
];

const KEPT_INDEX = `CREATE INDEX ${KEPT} ON tasks (project_id, status, entered_state_at)`;

const database = async (args: { statements: string[] }) => {
  const name = `naturali_engine_migration_task_deadline_indexes_${process.pid}_${databases.length}`;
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
           WHERE schemaname = 'public' AND tablename = 'tasks'
             AND indexname <> 'tasks_pkey'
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
  test('drops the deadline indexes, keeps the others, and a second run does nothing', async () => {
    const client = await database({
      statements: [TABLE, ...DEADLINE_INDEXES, KEPT_INDEX],
    });

    const first = await run({ client });
    expect(first.result.applied).toEqual([NAME]);
    expect(await indexesOf(client)).toEqual([KEPT]);

    const second = await run({ client });
    expect(second.result.applied).toEqual([]);
  });

  test('a dry run reports each drop and drops nothing', async () => {
    const client = await database({
      statements: [TABLE, ...DEADLINE_INDEXES, KEPT_INDEX],
    });
    const before = await indexesOf(client);

    const { log } = await run({ client, dryRun: true });
    expect(log).toContain(
      'DROP INDEX CONCURRENTLY IF EXISTS "tasks_status_hold_until_idx"'
    );
    expect(await indexesOf(client)).toEqual(before);
  });

  test('a database without them records it without running it', async () => {
    const client = await database({ statements: [TABLE, KEPT_INDEX] });

    const { result } = await run({ client });
    expect(result.detected).toEqual([NAME]);
    expect(await indexesOf(client)).toEqual([KEPT]);
  });
});
