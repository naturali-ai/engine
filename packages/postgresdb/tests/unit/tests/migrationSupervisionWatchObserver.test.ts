import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_watch_observer_${process.pid}`;
const NAME = '2026-12-28-supervision-watch-observer';

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

describe(NAME, () => {
  let client: Sequelize;

  const watch = (columns: string, values: string) => {
    return client.query(
      `INSERT INTO supervision_watches (supervision_id, subject, name${columns})
       VALUES (1, 'item', 'level'${values})`
    );
  };

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    await client.query(`
      CREATE TABLE supervision_watches (
        supervision_id integer, project_id integer, subject text, name text,
        PRIMARY KEY (supervision_id, subject, name));
      CREATE INDEX supervision_watches_project_id_subject_name_idx
        ON supervision_watches (project_id, subject, name);
    `);
    await watch('', '');
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('one reading has a watch for each observer, and one of nobody', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });
    expect(result.applied).toEqual([NAME]);

    await watch(', observer_identity', ", 'a'");
    await watch(', observer_identity', ", 'b'");
    await expect(watch('', '')).rejects.toThrow();
    const sql = `SELECT observer_identity FROM supervision_watches
                  ORDER BY observer_identity`;
    expect(await selectRows({ client, sql })).toEqual([
      { observer_identity: '' },
      { observer_identity: 'a' },
      { observer_identity: 'b' },
    ]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
