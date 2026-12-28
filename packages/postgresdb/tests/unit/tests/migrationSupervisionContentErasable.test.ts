import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_content_erasable_${process.pid}`;
const NAME = '2026-12-28-supervision-content-erasable';

const run = (client: Sequelize) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: client,
    log: () => {
      return undefined;
    },
  }).run({ names: [NAME] });
};

describe(NAME, () => {
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('lets the content go, and nothing else', async () => {
    await client.query(`
      CREATE TABLE supervisions (
        id integer PRIMARY KEY, subject text NOT NULL, config json NOT NULL,
        config_salt text NOT NULL, config_digest text NOT NULL,
        memory json NOT NULL);
      CREATE TABLE supervision_records (
        generation integer PRIMARY KEY, record jsonb NOT NULL,
        principal json NOT NULL, memory json NOT NULL, salts json NOT NULL);
      CREATE TABLE observations (
        id integer PRIMARY KEY, value_salt text NOT NULL,
        value_commitment text NOT NULL, observer_type text NOT NULL,
        observer_id text NOT NULL, observer_kind text NOT NULL,
        observer_identity text NOT NULL, observer_salt text NOT NULL);
      INSERT INTO supervision_records VALUES (1, '{}', '{}', '{"a":1}', '{}');
    `);

    expect((await run(client)).applied).toEqual([NAME]);

    const sql = `SELECT table_name || '.' || column_name AS name
                   FROM information_schema.columns
                  WHERE table_schema = 'public' AND is_nullable = 'NO'
                    AND table_name IN
                      ('supervisions', 'supervision_records', 'observations')
                  ORDER BY 1`;
    expect(await selectRows({ client, sql })).toEqual(
      [
        'observations.id',
        'observations.observer_kind',
        'observations.value_commitment',
        'supervision_records.generation',
        'supervision_records.record',
        'supervisions.config_digest',
        'supervisions.id',
        'supervisions.subject',
      ].map((name) => {
        return { name };
      })
    );
    const kept = 'SELECT memory FROM supervision_records';
    expect(await selectRows({ client, sql: kept })).toEqual([
      { memory: { a: 1 } },
    ]);
  });

  test('re-running it is a no-op', async () => {
    expect((await run(client)).applied).toEqual([]);
  });
});
