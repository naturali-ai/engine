import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_supervision_list_${process.pid}`;
const NAME = '2026-12-25-supervision-list-indexes';
const REPLACED = 'supervisions_project_id_idx';
const REPLACEMENT = 'supervisions_project_id_created_at_public_id_idx';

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

describe(NAME, () => {
  let client: Sequelize;

  const indexes = async () => {
    const rows = await selectRows<{ name: string }>({
      client,
      sql: `SELECT indexname AS name FROM pg_indexes
             WHERE tablename = 'supervisions' ORDER BY indexname`,
    });
    return rows.map(({ name }) => {
      return name;
    });
  };

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE supervisions (project_id integer NOT NULL,
        created_at timestamptz NOT NULL, public_id varchar(32) NOT NULL);
      CREATE INDEX ${REPLACED} ON supervisions (project_id);
    `);
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('a dry run changes nothing', async () => {
    const { log } = await run({ client, dryRun: true });
    expect(log).toContain(`DROP INDEX CONCURRENTLY IF EXISTS "${REPLACED}"`);
    expect(await indexes()).toEqual([REPLACED]);
  });

  test('replaces the index, and a second run does nothing', async () => {
    const first = await run({ client });
    expect(first.result.applied).toEqual([NAME]);
    expect(await indexes()).toEqual([REPLACEMENT]);

    const second = await run({ client });
    expect(second.result.applied).toEqual([]);
  });
});
