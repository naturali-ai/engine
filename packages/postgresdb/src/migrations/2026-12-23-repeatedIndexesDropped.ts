import { defineMigration } from '@ttoss/postgresdb';

/**
 * Indexes the models do not declare, each beside a declared one with the same
 * definition. `sync` creates an index under the name a model gives it and
 * never drops one, so an index named differently before stays beside it.
 */
const REPEATED_INDEXES = [
  {
    table: 'activity_entries',
    leftover: 'activity_entries_project_created_at',
    twin: 'activity_entries_project_id_created_at_idx',
  },
  {
    table: 'activity_entries',
    leftover: 'activity_entries_project_created_public_id',
    twin: 'activity_entries_project_id_created_at_public_id_idx',
  },
  {
    table: 'audit_entries',
    leftover: 'audit_entries_action_created_at',
    twin: 'audit_entries_action_created_at_idx',
  },
  {
    table: 'audit_entries',
    leftover: 'audit_entries_principal_id_created_at',
    twin: 'audit_entries_principal_id_created_at_idx',
  },
  {
    table: 'audit_entries',
    leftover: 'audit_entries_project_id_created_at',
    twin: 'audit_entries_project_id_created_at_idx',
  },
  {
    table: 'audit_entries',
    leftover: 'audit_entries_resource_public_id_created_at',
    twin: 'audit_entries_resource_public_id_created_at_idx',
  },
  {
    table: 'exception_items',
    leftover: 'exception_items_project_id_status_severity',
    twin: 'exception_items_project_id_status_severity_idx',
  },
  {
    table: 'generations',
    leftover: 'generations_agent_id_status_started_at',
    twin: 'generations_agent_id_status_started_at_idx',
  },
  {
    table: 'generations',
    leftover: 'generations_project_id_status_started_at',
    twin: 'generations_project_id_status_started_at_idx',
  },
  {
    table: 'generations',
    leftover: 'generations_trace_id',
    twin: 'generations_trace_id_idx',
  },
  {
    table: 'price_books',
    leftover: 'price_books_provider_model_component_effective_from',
    twin: 'price_books_provider_model_component_effective_from_idx',
  },
  {
    table: 'quotas',
    leftover: 'quotas_project_id',
    twin: 'quotas_project_id_idx',
  },
  {
    table: 'quotas',
    leftover: 'quotas_project_id_scope_scope_ref_metric',
    twin: 'quotas_project_id_scope_scope_ref_metric_idx',
  },
  {
    table: 'task_transitions',
    leftover: 'task_transitions_task_id_created_at',
    twin: 'task_transitions_task_id_created_at_idx',
  },
  {
    table: 'tasks',
    leftover: 'tasks_project_id_status_entered_state_at',
    twin: 'tasks_project_id_status_entered_state_at_idx',
  },
  {
    table: 'tasks',
    leftover: 'tasks_project_id_workflow_id_state_status',
    twin: 'tasks_project_id_workflow_id_state_status_idx',
  },
  {
    table: 'tasks',
    leftover: 'tasks_status_stall_deadline_at',
    twin: 'tasks_status_stall_deadline_at_idx',
  },
  {
    table: 'traces',
    leftover: 'traces_project_id_created_at',
    twin: 'traces_project_id_created_at_idx',
  },
  {
    table: 'usage_components',
    leftover: 'usage_components_usage_event_id',
    twin: 'usage_components_usage_event_id_idx',
  },
  {
    table: 'usage_events',
    leftover: 'usage_events_actor_id',
    twin: 'usage_events_actor_id_idx',
  },
  {
    table: 'usage_events',
    leftover: 'usage_events_generation_id',
    twin: 'usage_events_generation_id_idx',
  },
  {
    table: 'usage_events',
    leftover: 'usage_events_meter_type',
    twin: 'usage_events_meter_type_idx',
  },
  {
    table: 'usage_events',
    leftover: 'usage_events_orchestration_run_id',
    twin: 'usage_events_orchestration_run_id_idx',
  },
  {
    table: 'usage_events',
    leftover: 'usage_events_project_id_created_at',
    twin: 'usage_events_project_id_created_at_idx',
  },
  {
    table: 'usage_events',
    leftover: 'usage_events_session_id',
    twin: 'usage_events_session_id_idx',
  },
  {
    table: 'usage_events',
    leftover: 'usage_events_trace_id',
    twin: 'usage_events_trace_id_idx',
  },
  {
    table: 'usage_thresholds',
    leftover: 'usage_thresholds_project_id',
    twin: 'usage_thresholds_project_id_idx',
  },
] as const;

type RepeatedIndex = (typeof REPEATED_INDEXES)[number];

/** Bounds each wait of a drop, so a long transaction cannot hold the deploy. */
const LOCK_TIMEOUT_MS = 3_000;

/** A drop that times out is tried again after the others, up to this many passes. */
const PASSES = 3;

type Context = Parameters<Parameters<typeof defineMigration>[0]['up']>[0];

type Queryable = object & { query: (sql: string) => Promise<unknown> };

const isQueryable = (connection: object): connection is Queryable => {
  return 'query' in connection && typeof connection.query === 'function';
};

const dropStatement = (index: RepeatedIndex) => {
  return `DROP INDEX CONCURRENTLY IF EXISTS "${index.leftover}"`;
};

const leftoversIn = async (context: Context) => {
  const rows = await context.select<{ name: string }>({
    sql: `SELECT indexname AS name FROM pg_indexes
           WHERE schemaname = 'public' AND indexname = ANY($1)`,
    values: [
      REPEATED_INDEXES.map((index) => {
        return index.leftover;
      }),
    ],
  });
  const names = new Set(
    rows.map((row) => {
      return row.name;
    })
  );
  return REPEATED_INDEXES.filter((index) => {
    return names.has(index.leftover);
  });
};

type Comparison = {
  twin_usable: boolean;
  same_definition: boolean;
  depended_on: boolean;
};

/**
 * `pg_get_indexdef` names everything two indexes can differ in: table, access
 * method, columns and their order, operator classes, collations, uniqueness,
 * null handling, storage parameters and predicate. The index's own name is
 * the one part taken out.
 */
const definitionOf = (alias: string) => {
  return `regexp_replace(pg_get_indexdef(${alias}.oid),
            '^CREATE (UNIQUE )?INDEX \\S+ ON ', 'CREATE \\1INDEX ON ')`;
};

/** Why the leftover has to stay, or `undefined` when its twin replaces it. */
const reasonToKeep = async (args: {
  context: Context;
  index: RepeatedIndex;
}): Promise<string | undefined> => {
  const { index } = args;
  const [found] = await args.context.select<Comparison>({
    sql: `SELECT twin.indisvalid AND twin.indisready AND twin.indislive AS twin_usable,
                 ${definitionOf('l')} = ${definitionOf('t')} AS same_definition,
                 leftover.indisprimary OR leftover.indisreplident OR EXISTS (
                   SELECT 1 FROM pg_constraint k WHERE k.conindid = l.oid
                 ) AS depended_on
            FROM pg_class l
            JOIN pg_index leftover ON leftover.indexrelid = l.oid
            JOIN pg_class t ON t.relnamespace = l.relnamespace AND t.relname = $2
            JOIN pg_index twin ON twin.indexrelid = t.oid
           WHERE l.relnamespace = 'public'::regnamespace AND l.relname = $1`,
    values: [index.leftover, index.twin],
  });
  if (!found) return `${index.twin} does not exist`;
  if (!found.twin_usable) return `${index.twin} is not valid and ready`;
  if (!found.same_definition) return `${index.twin} is defined differently`;
  if (found.depended_on) {
    return 'a constraint or the replica identity depends on it';
  }
  return undefined;
};

/**
 * Runs on one borrowed connection, because `lock_timeout` belongs to the
 * session and the concurrent drop cannot share a transaction with the `SET`.
 * Answers the error rather than throwing it: an index that stays costs space,
 * and never a deploy.
 */
const drop = async (args: {
  context: Context;
  index: RepeatedIndex;
}): Promise<string | undefined> => {
  const { connectionManager } = args.context.client;
  const connection = await connectionManager.getConnection({ type: 'write' });
  try {
    if (!isQueryable(connection)) return 'the connection cannot run a query';
    await connection.query(`SET lock_timeout = ${LOCK_TIMEOUT_MS}`);
    try {
      await connection.query(dropStatement(args.index));
      return undefined;
    } finally {
      await connection.query('RESET lock_timeout');
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    connectionManager.releaseConnection(connection);
  }
};

export const repeatedIndexesDropped = defineMigration({
  name: '2026-12-23-repeated-indexes-dropped',
  description:
    'Drops 27 indexes that repeat an index the models declare, one at a time and without blocking writes. One whose twin is missing, invalid or different, that a constraint depends on, or that cannot be dropped in time stays, and the output says so.',
  isApplied: async (context) => {
    return (await leftoversIn(context)).length === 0;
  },
  up: async (context) => {
    let pending = await leftoversIn(context);
    for (let pass = 1; pass <= PASSES && pending.length > 0; pass += 1) {
      const failed: RepeatedIndex[] = [];
      for (const index of pending) {
        const reason = await reasonToKeep({ context, index });
        if (reason) {
          context.say(`kept ${index.leftover} on ${index.table}: ${reason}`);
          continue;
        }
        if (context.dryRun) {
          context.say(`would run ${dropStatement(index)}`);
          continue;
        }
        const failure = await drop({ context, index });
        if (!failure) {
          context.say(`dropped ${index.leftover}, repeated by ${index.twin}`);
        } else if (pass < PASSES) {
          failed.push(index);
        } else {
          context.say(
            `kept ${index.leftover} on ${index.table}: ${failure}. Run by hand: ${dropStatement(index)}`
          );
        }
      }
      pending = failed;
    }
  },
});
