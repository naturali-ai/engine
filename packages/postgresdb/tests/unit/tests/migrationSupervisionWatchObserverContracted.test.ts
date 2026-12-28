import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_watch_contracted_${process.pid}`;
const NAME = '2026-12-28-supervision-watch-observer-contracted';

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

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    // The trigger as `src/rowInvariants.ts` writes it.
    await client.query(`
      CREATE TABLE supervision_watches (
        supervision_id integer, project_id integer, subject text, name text,
        observer_identity text NOT NULL DEFAULT '',
        PRIMARY KEY (supervision_id, subject, name, observer_identity));
      INSERT INTO supervision_watches VALUES
        (1, 1, 'item', 'level', ''), (1, 1, 'item', 'level', 'a'),
        (2, 2, 'item', 'level', '');
      CREATE FUNCTION refuse_row_change() RETURNS trigger AS $$
      BEGIN
        IF OLD.project_id::text =
           current_setting('control.deleting_project', true) THEN
          RETURN OLD;
        END IF;
        RAISE EXCEPTION 'kept as written';
      END $$ LANGUAGE plpgsql;
      CREATE TRIGGER supervision_watches_kept
        BEFORE UPDATE OR DELETE ON supervision_watches
        FOR EACH ROW EXECUTE FUNCTION refuse_row_change();
    `);
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('the watches of nobody go, of every project, and no other', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });
    expect(result.applied).toEqual([NAME]);

    const sql = 'SELECT project_id, observer_identity FROM supervision_watches';
    expect(await selectRows({ client, sql })).toEqual([
      { project_id: 1, observer_identity: 'a' },
    ]);
  });

  test('a watch has to name somebody, and is kept again', async () => {
    await expect(
      client.query(
        `INSERT INTO supervision_watches (supervision_id, project_id, subject, name)
         VALUES (3, 1, 'item', 'level')`
      )
    ).rejects.toThrow('observer_identity');
    await expect(
      client.query('DELETE FROM supervision_watches')
    ).rejects.toThrow('kept as written');
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
