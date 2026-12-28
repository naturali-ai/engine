import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { runGivingWay } from './lockWait';
import {
  backfill,
  copyOf,
  syncName,
  WIDENED,
  type Widening,
} from './recordIdCopies';

const FOREIGN_KEY = 'usage_components_usage_event_id_fkey';

/** Indexes the swap keeps, each built on its copy beforehand. */
const KEPT_INDEXES: Record<string, Record<string, string>> = {
  usage_components: { usage_event_id: 'usage_components_usage_event_id_idx' },
};

const uniqueCopyIndex = (table: string) => {
  return `${table}_id_bigint_unique`;
};

const keptCopyIndex = (args: { table: string; column: string }) => {
  return `${args.table}_${copyOf(args.column)}_idx`;
};

const notNullCheck = (args: { table: string; column: string }) => {
  return `${args.table}_${copyOf(args.column)}_not_null`;
};

/** Every table holding an end of the foreign key. */
const holdsForeignKey = (table: string) => {
  return table === 'usage_events' || table === 'usage_components';
};

const narrowColumns = async (args: Widening) => {
  const { context, table, columns } = args;
  return context.select<{ column_name: string; data_type: string }>({
    sql: `SELECT column_name, data_type FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = $1
             AND (column_name = ANY($2) AND data_type <> 'bigint'
                  OR column_name = ANY($3))`,
    values: [table, columns, columns.map(copyOf)],
  });
};

const narrowSequence = async (args: Widening) => {
  return args.context.select({
    sql: `SELECT 1 FROM information_schema.sequences
           WHERE sequence_schema = current_schema()
             AND sequence_name = $1 AND data_type <> 'bigint'`,
    values: [`${args.table}_id_seq`],
  });
};

const isContracted = async (args: Widening) => {
  return (
    (await narrowColumns(args)).length === 0 &&
    (await narrowSequence(args)).length === 0
  );
};

const foreignKeyValidated = async (context: MigrationContext) => {
  const rows = await context.select<{ convalidated: boolean }>({
    sql: `SELECT convalidated FROM pg_constraint
           WHERE conname = $1 AND conrelid = 'usage_components'::regclass`,
    values: [FOREIGN_KEY],
  });
  return rows[0]?.convalidated;
};

/** The sequence `id` draws from; the swap fails closed without one. */
const sequenceOf = async (args: {
  context: MigrationContext;
  table: string;
}) => {
  const [row] = await args.context.select<{ sequence: string | null }>({
    sql: `SELECT pg_get_serial_sequence($1, 'id') AS sequence`,
    values: [args.table],
  });
  if (!row?.sequence)
    throw new Error(`${args.table}.id draws from no sequence`);
  return row.sequence;
};

const primaryKeyOf = async (args: {
  context: MigrationContext;
  table: string;
}) => {
  const [row] = await args.context.select<{ name: string }>({
    sql: `SELECT conname AS name FROM pg_constraint
           WHERE conrelid = $1::regclass AND contype = 'p'`,
    values: [args.table],
  });
  return row?.name;
};

/**
 * `CONCURRENTLY` builds without blocking writes, and a failed build leaves an
 * invalid index that `IF NOT EXISTS` would keep: it is dropped first.
 */
const buildConcurrently = async (args: {
  context: MigrationContext;
  name: string;
  definition: string;
}) => {
  const { context, name, definition } = args;
  const invalid = await context.select({
    sql: `SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
           WHERE c.relname = $1 AND NOT i.indisvalid`,
    values: [name],
  });
  if (invalid.length > 0) {
    await context.run({ sql: `DROP INDEX CONCURRENTLY IF EXISTS ${name}` });
  }
  await context.run({
    sql: `CREATE ${definition.replace('INDEX', `INDEX CONCURRENTLY IF NOT EXISTS ${name}`)}`,
  });
};

/**
 * A `NOT VALID` check takes its lock for an instant, and validating it blocks
 * no writer; `SET NOT NULL` then trusts it instead of scanning the table.
 */
const checkNotNull = async (args: Widening) => {
  const { context, table, columns } = args;
  for (const column of columns) {
    const name = notNullCheck({ table, column });
    const [check] = await context.select<{ convalidated: boolean }>({
      sql: `SELECT convalidated FROM pg_constraint
             WHERE conname = $1 AND conrelid = $2::regclass`,
      values: [name, table],
    });
    if (!check) {
      await runGivingWay({
        context,
        sql: `ALTER TABLE ${table} ADD CONSTRAINT ${name}
                CHECK (${copyOf(column)} IS NOT NULL) NOT VALID;`,
      });
    }
    if (!check?.convalidated) {
      await runGivingWay({
        context,
        sql: `ALTER TABLE ${table} VALIDATE CONSTRAINT ${name};`,
      });
    }
  }
};

const swapSql = (args: {
  table: string;
  columns: readonly string[];
  sequence: string;
  primaryKey: string | undefined;
  foreignKeyHeld: boolean;
}) => {
  const { table, columns, sequence, primaryKey, foreignKeyHeld } = args;
  const kept = KEPT_INDEXES[table] ?? {};
  return [
    `ALTER SEQUENCE ${sequence} AS bigint;`,
    // Dropping the column would drop the sequence it owns.
    `ALTER SEQUENCE ${sequence} OWNED BY NONE;`,
    foreignKeyHeld
      ? `ALTER TABLE usage_components DROP CONSTRAINT IF EXISTS ${FOREIGN_KEY};`
      : '',
    primaryKey ? `ALTER TABLE ${table} DROP CONSTRAINT ${primaryKey};` : '',
    `DROP TRIGGER IF EXISTS ${syncName(table)} ON ${table};`,
    `DROP FUNCTION IF EXISTS ${syncName(table)}();`,
    ...columns.map((column) => {
      return [
        `ALTER TABLE ${table} DROP COLUMN ${column};`,
        `ALTER TABLE ${table} RENAME COLUMN ${copyOf(column)} TO ${column};`,
        `ALTER TABLE ${table} ALTER COLUMN ${column} SET NOT NULL;`,
        `ALTER TABLE ${table} DROP CONSTRAINT ${notNullCheck({ table, column })};`,
      ].join('\n');
    }),
    `ALTER TABLE ${table} ALTER COLUMN id SET DEFAULT nextval('${sequence}'::regclass);`,
    `ALTER SEQUENCE ${sequence} OWNED BY ${table}.id;`,
    `ALTER TABLE ${table} ADD CONSTRAINT ${table}_pkey
       PRIMARY KEY USING INDEX ${uniqueCopyIndex(table)};`,
    ...Object.entries(kept).map(([column, name]) => {
      return `ALTER INDEX ${keptCopyIndex({ table, column })} RENAME TO ${name};`;
    }),
  ].join('\n');
};

/** Swaps a table's backfilled copies in, under one short lock. */
const swapCopies = async (args: Widening & { foreignKeyHeld: boolean }) => {
  const { context, table, columns, foreignKeyHeld } = args;
  await backfill({ context, table, columns });
  await buildConcurrently({
    context,
    name: uniqueCopyIndex(table),
    definition: `UNIQUE INDEX ON ${table} (${copyOf('id')})`,
  });
  for (const column of Object.keys(KEPT_INDEXES[table] ?? {})) {
    await buildConcurrently({
      context,
      name: keptCopyIndex({ table, column }),
      definition: `INDEX ON ${table} (${copyOf(column)})`,
    });
  }
  await checkNotNull({ context, table, columns });
  const sequence = await sequenceOf({ context, table });
  const primaryKey = await primaryKeyOf({ context, table });
  await runGivingWay({
    context,
    sql: swapSql({ table, columns, sequence, primaryKey, foreignKeyHeld }),
  });
};

/** A table the expand found empty has no copy, and little to rewrite. */
const widenInPlace = async (args: Widening) => {
  const { context, table, columns } = args;
  const sequence = await sequenceOf({ context, table });
  const altered = columns.map((column) => {
    return `ALTER COLUMN ${column} TYPE bigint`;
  });
  await runGivingWay({
    context,
    sql: `ALTER TABLE ${table} ${altered.join(', ')};
          ALTER SEQUENCE ${sequence} AS bigint;`,
  });
};

const restoreForeignKey = async (context: MigrationContext) => {
  const validated = await foreignKeyValidated(context);
  if (validated === undefined) {
    await runGivingWay({
      context,
      sql: `ALTER TABLE usage_components ADD CONSTRAINT ${FOREIGN_KEY}
              FOREIGN KEY (usage_event_id) REFERENCES usage_events (id)
              ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;`,
    });
  }
  if (!validated) {
    await runGivingWay({
      context,
      sql: `ALTER TABLE usage_components VALIDATE CONSTRAINT ${FOREIGN_KEY};`,
    });
  }
};

const bothUsageTables = async (context: MigrationContext) => {
  return (
    (await context.tableExists({ table: 'usage_events' })) &&
    (await context.tableExists({ table: 'usage_components' }))
  );
};

/**
 * contract-of: 2026-12-27-record-ids-bigint
 *
 * Swaps each 64-bit copy in under its column's name. Every table rewrite and
 * scan runs before the swap, which holds its exclusive lock for an instant.
 */
export const recordIdsBigintContracted = defineMigration({
  name: '2026-12-28-record-ids-bigint-contracted',
  description:
    'Swaps the bigint copies of the ids of audit_entries, usage_events, usage_components and webhook_deliveries in for the integer columns, and drops their triggers.',
  isApplied: async (context) => {
    for (const [table, columns] of Object.entries(WIDENED)) {
      if (!(await context.tableExists({ table }))) continue;
      if (!(await isContracted({ context, table, columns }))) return false;
    }
    if (!(await bothUsageTables(context))) return true;
    return (await foreignKeyValidated(context)) === true;
  },
  up: async (context) => {
    for (const [table, columns] of Object.entries(WIDENED)) {
      if (!(await context.tableExists({ table }))) continue;
      const widening = { context, table, columns };
      const narrow = await narrowColumns(widening);
      const copies = narrow.filter((row) => {
        return columns.map(copyOf).includes(row.column_name);
      });
      if (copies.length === 0) {
        if (await isContracted(widening)) continue;
        context.say(`widening the ids of ${table} in place`);
        await widenInPlace(widening);
        continue;
      }
      if (copies.length !== columns.length) {
        throw new Error(`${table} carries only some of its bigint copies`);
      }
      context.say(`swapping the bigint ids of ${table} in`);
      await swapCopies({
        ...widening,
        foreignKeyHeld:
          holdsForeignKey(table) && (await bothUsageTables(context)),
      });
    }
    if (await bothUsageTables(context)) await restoreForeignKey(context);
  },
});
