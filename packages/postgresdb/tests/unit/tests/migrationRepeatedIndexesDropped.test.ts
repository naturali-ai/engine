import type { Sequelize } from '@ttoss/postgresdb';
import { createMigrationRunner, initialize } from '@ttoss/postgresdb';

// The built output, not `src`: Babel rejects a decorated `declare` field.
import { MIGRATIONS, models } from '../../../dist/index.cjs';
import {
  connectTo,
  createDatabase,
  createEmptyDatabase,
  databaseConnection,
  dropDatabase,
  selectRows,
} from './migrationFixtures';

jest.setTimeout(180_000);

const NAME = '2026-12-23-repeated-indexes-dropped';
const LEFTOVER = 'audit_entries_action_created_at';
const KEPT = 'audit_entries_action_created_at_idx';
const COMMAND = `DROP INDEX CONCURRENTLY IF EXISTS "${LEFTOVER}"`;

const databases: string[] = [];
const clients: Sequelize[] = [];

const TABLE = `
  CREATE TABLE audit_entries (
    id serial PRIMARY KEY,
    action varchar(255) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`;

const database = async (args: { statements: string[] }) => {
  const name = `naturali_engine_migration_repeated_indexes_${process.pid}_${databases.length}`;
  databases.push(name);
  const client = await createDatabase(name);
  clients.push(client);
  for (const statement of args.statements) await client.query(statement);
  return { client, name };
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

const indexesOf = async (args: { client: Sequelize }) => {
  const rows = await selectRows<{ name: string }>({
    client: args.client,
    sql: `SELECT indexname AS name FROM pg_indexes
           WHERE schemaname = 'public' AND tablename = 'audit_entries'
             AND indexname <> 'audit_entries_pkey'
           ORDER BY indexname`,
  });
  return rows.map((row) => {
    return row.name;
  });
};

const leftoverIndex = (definition = '(action, created_at)') => {
  return `CREATE INDEX ${LEFTOVER} ON audit_entries ${definition}`;
};

const keptIndex = (definition = '(action, created_at)') => {
  return `CREATE INDEX ${KEPT} ON audit_entries ${definition}`;
};

const markInvalid = (index: string) => {
  return `UPDATE pg_index SET indisvalid = false
           WHERE indexrelid = '${index}'::regclass`;
};

afterAll(async () => {
  for (const client of clients) await client.close();
  for (const name of databases) await dropDatabase(name);
});

describe(NAME, () => {
  test('drops the leftover, keeps its twin, and a second run does nothing', async () => {
    const { client } = await database({
      statements: [TABLE, leftoverIndex(), keptIndex()],
    });

    const first = await run({ client });
    expect(first.result.applied).toEqual([NAME]);
    expect(await indexesOf({ client })).toEqual([KEPT]);

    const second = await run({ client });
    expect(second.result.applied).toEqual([]);
    expect(await indexesOf({ client })).toEqual([KEPT]);
  });

  test('leaves the lock timeout of the pooled connections as it was', async () => {
    const { client } = await database({
      statements: [TABLE, leftoverIndex(), keptIndex()],
    });
    await run({ client });

    const timeouts = await Promise.all(
      Array.from({ length: 5 }, () => {
        return selectRows<{ lock_timeout: string }>({
          client,
          sql: `SELECT current_setting('lock_timeout') AS lock_timeout`,
        });
      })
    );
    expect(
      new Set(
        timeouts.map(([row]) => {
          return row.lock_timeout;
        })
      )
    ).toEqual(new Set(['0']));
  });

  test('a dry run reports the drop and drops nothing', async () => {
    const { client } = await database({
      statements: [TABLE, leftoverIndex(), keptIndex()],
    });

    const { log } = await run({ client, dryRun: true });
    expect(log).toContain(COMMAND);
    expect(await indexesOf({ client })).toEqual([LEFTOVER, KEPT]);
  });

  test('a database without the leftovers records it without running it', async () => {
    const { client } = await database({ statements: [TABLE, keptIndex()] });

    const { result } = await run({ client });
    expect(result.detected).toEqual([NAME]);
    expect(await indexesOf({ client })).toEqual([KEPT]);
  });

  test('drops a leftover an interrupted drop left invalid', async () => {
    const { client } = await database({
      statements: [TABLE, leftoverIndex(), keptIndex(), markInvalid(LEFTOVER)],
    });

    await run({ client });
    expect(await indexesOf({ client })).toEqual([KEPT]);
  });

  test.each([
    { why: 'the twin is missing', statements: [leftoverIndex()] },
    {
      why: 'the twin is invalid',
      statements: [leftoverIndex(), keptIndex(), markInvalid(KEPT)],
    },
    {
      why: 'the twin orders the columns differently',
      statements: [leftoverIndex(), keptIndex('(created_at, action)')],
    },
    {
      why: 'the twin sorts a column the other way',
      statements: [leftoverIndex(), keptIndex('(action, created_at DESC)')],
    },
    {
      why: 'the twin covers part of the rows',
      statements: [
        leftoverIndex(),
        keptIndex("(action, created_at) WHERE action <> 'x'"),
      ],
    },
    {
      why: 'the twin uses another operator class',
      statements: [
        leftoverIndex(),
        keptIndex('(action varchar_pattern_ops, created_at)'),
      ],
    },
    {
      why: 'the twin uses another access method',
      statements: [
        leftoverIndex('(action)'),
        `CREATE INDEX ${KEPT} ON audit_entries USING hash (action)`,
      ],
    },
    {
      why: 'only the leftover is unique',
      statements: [
        `CREATE UNIQUE INDEX ${LEFTOVER} ON audit_entries (action, created_at)`,
        keptIndex(),
      ],
    },
    {
      why: 'the leftover backs a unique constraint',
      statements: [
        `ALTER TABLE audit_entries ADD CONSTRAINT ${LEFTOVER} UNIQUE (action, created_at)`,
        `CREATE UNIQUE INDEX ${KEPT} ON audit_entries (action, created_at)`,
      ],
    },
    {
      why: 'a foreign key depends on the leftover',
      statements: [
        `CREATE UNIQUE INDEX ${LEFTOVER} ON audit_entries (action)`,
        `CREATE TABLE dependents (action varchar(255) REFERENCES audit_entries (action))`,
        `CREATE UNIQUE INDEX ${KEPT} ON audit_entries (action)`,
      ],
    },
    {
      why: 'the leftover is the replica identity',
      statements: [
        `CREATE UNIQUE INDEX ${LEFTOVER} ON audit_entries (action, created_at)`,
        `CREATE UNIQUE INDEX ${KEPT} ON audit_entries (action, created_at)`,
        `ALTER TABLE audit_entries REPLICA IDENTITY USING INDEX ${LEFTOVER}`,
      ],
    },
  ])('keeps the leftover and finishes when $why', async ({ statements }) => {
    const { client } = await database({ statements: [TABLE, ...statements] });
    const before = await indexesOf({ client });

    const { result, log } = await run({ client });
    expect(result.applied).toEqual([NAME]);
    expect(log).toContain(`kept ${LEFTOVER}`);
    expect(await indexesOf({ client })).toEqual(before);
  });

  test('a long transaction delays neither the deploy nor the writes', async () => {
    const { client, name } = await database({
      statements: [TABLE, leftoverIndex(), keptIndex()],
    });
    const other = connectTo(name);
    clients.push(other);
    const insert = `INSERT INTO audit_entries (action) VALUES ('x')`;
    const open = await other.transaction();
    await other.query(insert, { transaction: open });

    let finished = false;
    const running = run({ client }).finally(() => {
      finished = true;
    });
    let writes = 0;
    try {
      while (!finished) {
        await other.transaction(async (transaction) => {
          await other.query(`SET LOCAL lock_timeout = '500ms'`, {
            transaction,
          });
          await other.query(insert, { transaction });
        });
        writes += 1;
        await new Promise((resolve) => {
          setTimeout(resolve, 100);
        });
      }
    } finally {
      await open.rollback();
    }
    const { result, log } = await running;

    expect(result.applied).toEqual([NAME]);
    expect(writes).toBeGreaterThan(5);
    expect(log).toContain(`kept ${LEFTOVER}`);
    expect(log).toContain(COMMAND);

    await client.query(COMMAND);
    expect(await indexesOf({ client })).toEqual([KEPT]);
  });

  test('a later pass drops what a short transaction held', async () => {
    const { client, name } = await database({
      statements: [TABLE, leftoverIndex(), keptIndex()],
    });
    const other = connectTo(name);
    clients.push(other);
    const open = await other.transaction();
    await other.query(`INSERT INTO audit_entries (action) VALUES ('x')`, {
      transaction: open,
    });
    const released = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        open.rollback().then(resolve, reject);
      }, 4_000);
    });

    await run({ client }).finally(() => {
      return released;
    });
    expect(await indexesOf({ client })).toEqual([KEPT]);
  });
});

const TWIN_OF_ANOTHER_STEM: Record<string, string> = {
  activity_entries_project_created_at:
    'activity_entries_project_id_created_at_idx',
  activity_entries_project_created_public_id:
    'activity_entries_project_id_created_at_public_id_idx',
};

const REPEATED = [
  'activity_entries_project_created_at',
  'activity_entries_project_created_public_id',
  'audit_entries_action_created_at',
  'audit_entries_principal_id_created_at',
  'audit_entries_project_id_created_at',
  'audit_entries_resource_public_id_created_at',
  'exception_items_project_id_status_severity',
  'generations_agent_id_status_started_at',
  'generations_project_id_status_started_at',
  'generations_trace_id',
  'price_books_provider_model_component_effective_from',
  'quotas_project_id',
  'quotas_project_id_scope_scope_ref_metric',
  'task_transitions_task_id_created_at',
  'tasks_project_id_status_entered_state_at',
  'tasks_project_id_workflow_id_state_status',
  'tasks_status_stall_deadline_at',
  'traces_project_id_created_at',
  'usage_components_usage_event_id',
  'usage_events_actor_id',
  'usage_events_generation_id',
  'usage_events_meter_type',
  'usage_events_orchestration_run_id',
  'usage_events_project_id_created_at',
  'usage_events_session_id',
  'usage_events_trace_id',
  'usage_thresholds_project_id',
];

describe('on the schema the models declare', () => {
  test('each twin is an index the models declare, and each leftover is dropped', async () => {
    const name = `naturali_engine_migration_repeated_indexes_${process.pid}_models`;
    databases.push(name);
    await createEmptyDatabase(name);
    const { sequelize } = await initialize({
      models,
      logging: false,
      database: name,
      ...databaseConnection(),
    });
    clients.push(sequelize);
    await sequelize.sync();

    const definitions = async () => {
      return selectRows<{ name: string; definition: string }>({
        client: sequelize,
        sql: `SELECT indexname AS name, indexdef AS definition FROM pg_indexes
               WHERE schemaname = 'public' AND tablename <> 'schema_migrations'
               ORDER BY indexname`,
      });
    };
    const declared = await definitions();
    const pairs = REPEATED.map((leftover) => {
      const twin = TWIN_OF_ANOTHER_STEM[leftover] ?? `${leftover}_idx`;
      return { leftover, twin };
    });
    for (const { leftover, twin } of pairs) {
      const index = declared.find((entry) => {
        return entry.name === twin;
      });
      expect({ twin, declared: Boolean(index) }).toEqual({
        twin,
        declared: true,
      });
      await sequelize.query(
        (index?.definition ?? '').replace(` ${twin} `, ` ${leftover} `)
      );
    }
    expect(await definitions()).toHaveLength(declared.length + pairs.length);

    const { log } = await run({ client: sequelize });
    expect(log).not.toContain('kept ');
    expect(await definitions()).toEqual(declared);
  });
});
