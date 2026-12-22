import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

/** The tables the queue table replaces, each a view from here on. */
const QUEUE_ITEM_VIEWS = ['orchestration_run_tasks', 'eval_run_tasks'];

const isBaseTable = async (
  context: MigrationContext,
  table: string
): Promise<boolean> => {
  const rows = await context.select({
    sql: `SELECT 1 FROM information_schema.tables
           WHERE table_schema = current_schema() AND table_name = '${table}'
             AND table_type = 'BASE TABLE'`,
  });
  return rows.length > 0;
};

const CREATE_TABLE = `
CREATE TABLE IF NOT EXISTS queue_items (
  id SERIAL PRIMARY KEY,
  public_id VARCHAR(32) NOT NULL,
  queue VARCHAR(64) NOT NULL,
  thread VARCHAR(255),
  group_key VARCHAR(255),
  dedupe_key VARCHAR(255),
  payload JSON NOT NULL,
  available_at TIMESTAMP WITH TIME ZONE NOT NULL,
  claimed_at TIMESTAMP WITH TIME ZONE,
  lease_expires_at TIMESTAMP WITH TIME ZONE,
  attempts INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  error JSON,
  failed_at TIMESTAMP WITH TIME ZONE,
  created_at TIMESTAMP WITH TIME ZONE NOT NULL,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS queue_items_public_id_unique
  ON queue_items (public_id);
CREATE UNIQUE INDEX IF NOT EXISTS queue_items_queue_dedupe_key_unique
  ON queue_items (queue, dedupe_key) WHERE failed_at IS NULL;
CREATE INDEX IF NOT EXISTS queue_items_queue_available_at_idx
  ON queue_items (queue, available_at) WHERE failed_at IS NULL;
CREATE INDEX IF NOT EXISTS queue_items_queue_thread_id_idx
  ON queue_items (queue, thread, id) WHERE failed_at IS NULL;
CREATE INDEX IF NOT EXISTS queue_items_queue_group_key_idx
  ON queue_items (queue, group_key);`;

/** The columns both old tables and the new one share, name for name. */
const SHARED =
  'public_id, available_at, claimed_at, lease_expires_at, attempts, created_at, updated_at';

/**
 * A run task keeps its id: a worker of the previous release acknowledges the
 * row it holds by it. `CASE` keeps the cast off another queue's group key,
 * whatever order the planner evaluates the conditions in.
 */
const ORCHESTRATION_RUN_TASKS = `
INSERT INTO queue_items (id, queue, group_key, payload, ${SHARED})
  SELECT id, 'orchestration_runs', orchestration_run_id::text,
         json_build_object('kind', kind::text), ${SHARED}
    FROM orchestration_run_tasks;
DROP TABLE orchestration_run_tasks;
CREATE VIEW orchestration_run_tasks AS
  SELECT id,
         CASE WHEN queue = 'orchestration_runs' THEN group_key::integer END
           AS orchestration_run_id,
         payload ->> 'kind' AS kind, ${SHARED}
    FROM queue_items
   WHERE queue = 'orchestration_runs' AND failed_at IS NULL;
CREATE FUNCTION orchestration_run_tasks_insert() RETURNS trigger AS $$
BEGIN
  NEW.id := COALESCE(NEW.id, nextval('queue_items_id_seq'));
  INSERT INTO queue_items (id, queue, group_key, payload, ${SHARED})
    VALUES (NEW.id, 'orchestration_runs', NEW.orchestration_run_id::text,
            json_build_object('kind', NEW.kind), NEW.public_id,
            NEW.available_at, NEW.claimed_at, NEW.lease_expires_at,
            COALESCE(NEW.attempts, 0), NEW.created_at, NEW.updated_at);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER orchestration_run_tasks_insert
  INSTEAD OF INSERT ON orchestration_run_tasks
  FOR EACH ROW EXECUTE FUNCTION orchestration_run_tasks_insert();`;

/**
 * An eval task's id is negated in both directions: the two old tables number
 * their rows alike, and a worker of the previous release still acknowledges the
 * row it holds by the number it read.
 */
const EVAL_RUN_TASKS = `
INSERT INTO queue_items (id, queue, group_key, dedupe_key, payload, ${SHARED})
  SELECT -id, 'eval_items', eval_run_id::text,
         eval_run_id || ':' || dataset_item_id,
         json_build_object('datasetItemId', dataset_item_id), ${SHARED}
    FROM eval_run_tasks;
DROP TABLE eval_run_tasks;
CREATE VIEW eval_run_tasks AS
  SELECT -id AS id,
         CASE WHEN queue = 'eval_items' THEN group_key::integer END
           AS eval_run_id,
         CASE WHEN queue = 'eval_items'
              THEN (payload ->> 'datasetItemId')::integer END
           AS dataset_item_id, ${SHARED}
    FROM queue_items
   WHERE queue = 'eval_items' AND failed_at IS NULL;
CREATE FUNCTION eval_run_tasks_insert() RETURNS trigger AS $$
BEGIN
  NEW.id := COALESCE(NEW.id, -nextval('queue_items_id_seq'));
  INSERT INTO queue_items (id, queue, group_key, dedupe_key, payload, ${SHARED})
    VALUES (-NEW.id, 'eval_items', NEW.eval_run_id::text,
            NEW.eval_run_id || ':' || NEW.dataset_item_id,
            json_build_object('datasetItemId', NEW.dataset_item_id),
            NEW.public_id, NEW.available_at, NEW.claimed_at,
            NEW.lease_expires_at, COALESCE(NEW.attempts, 0), NEW.created_at,
            NEW.updated_at)
    ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER eval_run_tasks_insert
  INSTEAD OF INSERT ON eval_run_tasks
  FOR EACH ROW EXECUTE FUNCTION eval_run_tasks_insert();`;

/**
 * Expand of the one queue table: `queue_items` holds every queue's items, and
 * `orchestration_run_tasks` and `eval_run_tasks` become views of it through
 * which the previous release enqueues, claims and acknowledges the same items
 * the new one does. Rows waiting or held at the deploy move with their claim.
 * The contract drops the views and their functions.
 */
export const queueItems = defineMigration({
  name: '2026-12-22-queue-items',
  description:
    'queue_items, holding the rows of orchestration_run_tasks and eval_run_tasks, which become views of it.',
  isApplied: async (context) => {
    for (const table of QUEUE_ITEM_VIEWS) {
      if (await isBaseTable(context, table)) return false;
    }
    return true;
  },
  up: async (context) => {
    const present: string[] = [];
    for (const table of QUEUE_ITEM_VIEWS) {
      if (await isBaseTable(context, table)) present.push(table);
    }
    context.say('moving the queued tasks to queue_items');
    // One string: the lock, the copy and the views land together, so no
    // worker's write falls between them.
    await context.run({
      sql: [
        CREATE_TABLE,
        ...present.map((table) => {
          return `LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE;`;
        }),
        ...(present.includes('orchestration_run_tasks')
          ? [ORCHESTRATION_RUN_TASKS]
          : []),
        ...(present.includes('eval_run_tasks') ? [EVAL_RUN_TASKS] : []),
        `SELECT setval('queue_items_id_seq',
           GREATEST((SELECT COALESCE(MAX(id), 0) FROM queue_items), 0) + 1, false);`,
      ].join('\n'),
    });
  },
});
