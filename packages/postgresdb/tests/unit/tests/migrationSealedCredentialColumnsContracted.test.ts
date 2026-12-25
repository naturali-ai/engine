import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS } from '../../../dist/index.cjs';
import { createDatabase, dropDatabase, selectRows } from './migrationFixtures';

jest.setTimeout(180_000);

const DATABASE = `naturali_engine_migration_sealed_credentials_contracted_${process.pid}`;
const EXPAND = '2026-12-24-sealed-credential-columns';
const NAME = '2026-12-25-sealed-credential-columns-contracted';

const CLEAR = [
  ['sessions', 'tool_context'],
  ['tasks', 'tool_context'],
  ['tasks', 'authority'],
  ['triggers', 'tool_context'],
  ['orchestration_runs', 'tool_context'],
  ['orchestration_runs', 'authority'],
  ['eval_runs', 'tool_context'],
  ['eval_runs', 'authority'],
  ['generations', 'pending_state'],
  ['generations', 'authority'],
  ['trigger_firings', 'authority'],
  ['playbook_executions', 'authority'],
] as const;

const TABLES = [
  ...new Set(
    CLEAR.map(([table]) => {
      return table;
    })
  ),
];

const runnerFor = (args: { client: Sequelize }) => {
  return createMigrationRunner({
    migrations: MIGRATIONS,
    sequelize: args.client,
    log: () => {
      return undefined;
    },
  });
};

const columnsLeft = (args: { client: Sequelize }) => {
  return selectRows({
    client: args.client,
    sql: `SELECT table_name || '.' || column_name AS name
            FROM information_schema.columns
           WHERE table_schema = current_schema()
             AND column_name IN ('tool_context', 'authority', 'pending_state',
                                 'tool_context_sealed', 'authority_sealed',
                                 'pending_state_sealed')
           ORDER BY 1`,
  });
};

describe(NAME, () => {
  let client: Sequelize;

  beforeAll(async () => {
    client = await createDatabase(DATABASE);
    const columns = (table: string) => {
      return CLEAR.filter(([name]) => {
        return name === table;
      })
        .map(([, column]) => {
          return `, ${column} json`;
        })
        .join('');
    };
    await client.query(
      TABLES.map((table) => {
        return `CREATE TABLE ${table} (id serial PRIMARY KEY${columns(table)});
                INSERT INTO ${table} DEFAULT VALUES;`;
      }).join('\n')
    );
    await runnerFor({ client }).run({ names: [EXPAND] });
    await client.query(
      `UPDATE sessions SET tool_context = '{"a":"b"}' WHERE id = 1`
    );
  });

  afterAll(async () => {
    await client?.close();
    await dropDatabase(DATABASE);
  });

  test('refuses, dropping nothing, while a clear column holds a value', async () => {
    const before = await columnsLeft({ client });

    await expect(runnerFor({ client }).run({ names: [NAME] })).rejects.toThrow(
      /sessions\.tool_context/
    );
    expect(await columnsLeft({ client })).toEqual(before);
  });

  test('drops every clear column, its triggers and the function, keeping the sealed ones', async () => {
    await client.query(
      `UPDATE sessions SET tool_context_sealed = 'sealed' WHERE id = 1`
    );

    await runnerFor({ client }).run({ names: [NAME] });

    expect(await columnsLeft({ client })).toEqual(
      CLEAR.map(([table, column]) => {
        return { name: `${table}.${column}_sealed` };
      }).sort((a, b) => {
        return a.name < b.name ? -1 : 1;
      })
    );
    expect(
      await selectRows({
        client,
        sql: `SELECT tgname AS name FROM pg_trigger WHERE tgname LIKE '%_clears'
              UNION ALL
              SELECT proname FROM pg_proc
               WHERE proname = 'sealed_credential_clears'`,
      })
    ).toEqual([]);
    expect(
      await selectRows({
        client,
        sql: 'SELECT tool_context_sealed AS sealed FROM sessions',
      })
    ).toEqual([{ sealed: 'sealed' }]);
  });

  test('re-running it is a no-op', async () => {
    const result = await runnerFor({ client }).run({ names: [NAME] });

    expect(result.applied).toEqual([]);
  });
});
