import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import {
  columnType,
  createDatabase,
  dropDatabase,
  selectRows,
} from './migrationFixtures';

jest.setTimeout(120_000);

const DATABASE = `naturali_engine_migration_sealed_credentials_${process.pid}`;
const NAME = '2026-12-24-sealed-credential-columns';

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
    await client.query(`
      CREATE TABLE sessions (id serial PRIMARY KEY, tool_context json);
      CREATE TABLE tasks (
        id serial PRIMARY KEY, tool_context json, authority json);
      INSERT INTO sessions (id, tool_context) VALUES (1, '{"a":"b"}');
      INSERT INTO tasks (id, tool_context, authority)
        VALUES (1, '{"a":"b"}', '{"project":"p"}');
    `);
    await runnerFor({ client }).run({ names: [NAME] });
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('adds a sealed text column beside each clear one, leaving values', async () => {
    for (const [table, column] of [
      ['sessions', 'tool_context_sealed'],
      ['tasks', 'tool_context_sealed'],
      ['tasks', 'authority_sealed'],
    ]) {
      expect(await columnType({ client, table, column })).toBe('text');
    }
    expect(
      await selectRows({
        client,
        sql: 'SELECT tool_context::text AS clear FROM sessions',
      })
    ).toEqual([{ clear: '{"a":"b"}' }]);
  });

  test('writing the sealed column clears the clear one', async () => {
    await client.query(
      `UPDATE tasks SET authority_sealed = 'sealed' WHERE id = 1`
    );
    expect(
      await selectRows({
        client,
        sql: `SELECT tool_context::text AS bag, authority::text AS clear,
                     authority_sealed AS sealed FROM tasks`,
      })
    ).toEqual([{ bag: '{"a":"b"}', clear: null, sealed: 'sealed' }]);
  });

  test('writing the clear column clears the sealed one', async () => {
    await client.query(
      `UPDATE sessions SET tool_context_sealed = 'sealed' WHERE id = 1;
       UPDATE sessions SET tool_context = '{"c":"d"}' WHERE id = 1`
    );
    expect(
      await selectRows({
        client,
        sql: `SELECT tool_context::text AS clear,
                     tool_context_sealed AS sealed FROM sessions`,
      })
    ).toEqual([{ clear: '{"c":"d"}', sealed: null }]);
  });

  test('applies with the columns it names absent, and only once', async () => {
    await runnerFor({ client }).run({ names: [NAME] });
    const report = await runnerFor({ client }).status();
    const entry = report.migrations.find((migration) => {
      return migration.name === NAME;
    });
    expect(entry?.applied).not.toBeNull();
  });
});
