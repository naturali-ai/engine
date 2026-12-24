import type { ModelCtor } from '@ttoss/postgresdb';

/** Names the project whose deletion alone may remove a row held here. */
export const DELETING_PROJECT_SETTING = 'control.deleting_project';

const REFUSE_CHANGE = `
  CREATE OR REPLACE FUNCTION refuse_row_change() RETURNS trigger AS $$
  BEGIN
    IF TG_OP = 'DELETE' THEN
      IF OLD.project_id::text =
         current_setting('${DELETING_PROJECT_SETTING}', true) THEN
        RETURN OLD;
      END IF;
    END IF;
    RAISE EXCEPTION '% on % is refused: its rows are kept as written',
      TG_OP, TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END $$ LANGUAGE plpgsql;`;

const keep = (args: { table: string; on: string }): string => {
  const { table, on } = args;
  return `${REFUSE_CHANGE}
  CREATE OR REPLACE TRIGGER ${table}_kept BEFORE ${on} ON ${table}
    FOR EACH ROW EXECUTE FUNCTION refuse_row_change();
  CREATE OR REPLACE TRIGGER ${table}_not_truncated BEFORE TRUNCATE ON ${table}
    FOR EACH STATEMENT EXECUTE FUNCTION refuse_row_change();`;
};

const immutable = (table: string): string => {
  return keep({ table, on: 'UPDATE OR DELETE' });
};

/** `set` is what the row does not choose when it is inserted. */
const starting = (args: { table: string; set: string }): string => {
  const { table, set } = args;
  return `
  CREATE OR REPLACE FUNCTION ${table}_start() RETURNS trigger AS $$
  BEGIN
    ${set}
    RETURN NEW;
  END $$ LANGUAGE plpgsql;
  CREATE OR REPLACE TRIGGER ${table}_start BEFORE INSERT ON ${table}
    FOR EACH ROW EXECUTE FUNCTION ${table}_start();`;
};

/**
 * Each column names a row of the same project, or that project could not be
 * deleted, with the same `copies` (its column: ours). Checked after the insert,
 * when a parent in the same statement or just committed is visible.
 */
const within = (args: {
  table: string;
  parents: Record<string, { of: string; copies?: Record<string, string> }>;
}): string => {
  const { table, parents } = args;
  const checks = Object.entries(parents).map(([column, { of, copies }]) => {
    const agreed = Object.entries({ project_id: 'project_id', ...copies });
    const agrees = agreed.map(([theirs, ours]) => {
      return ` AND ${theirs} = NEW.${ours}`;
    });
    const same = agreed.map(([, ours]) => {
      return ours;
    });
    return `
    IF NEW.${column} IS NOT NULL AND NOT EXISTS (
      SELECT FROM ${of} WHERE id = NEW.${column}${agrees.join('')}
    ) THEN
      RAISE EXCEPTION '${table}.${column} names no row with the same ${same.join(', ')}'
        USING ERRCODE = 'restrict_violation';
    END IF;`;
  });
  return `
  CREATE OR REPLACE FUNCTION ${table}_within() RETURNS trigger AS $$
  BEGIN${checks.join('')}
    RETURN NULL;
  END $$ LANGUAGE plpgsql;
  CREATE OR REPLACE TRIGGER ${table}_within AFTER INSERT ON ${table}
    FOR EACH ROW EXECUTE FUNCTION ${table}_within();`;
};

/** A table with an update of its own, which `follow` checks and completes. */
const following = (args: { table: string; follow: string }): string => {
  const { table, follow } = args;
  return `${keep({ table, on: 'DELETE' })}
  CREATE OR REPLACE FUNCTION ${table}_follow() RETURNS trigger AS $$
  ${follow} $$ LANGUAGE plpgsql;
  CREATE OR REPLACE TRIGGER ${table}_follow BEFORE UPDATE ON ${table}
    FOR EACH ROW EXECUTE FUNCTION ${table}_follow();`;
};

/** Inserting the row moves its parent, whose own trigger judges the move. */
const advancing = (args: { table: string; advance: string }): string => {
  const { table, advance } = args;
  return `${immutable(table)}
  CREATE OR REPLACE FUNCTION ${table}_advance() RETURNS trigger AS $$
  BEGIN
    ${advance};
    RETURN NULL;
  END $$ LANGUAGE plpgsql;
  CREATE OR REPLACE TRIGGER ${table}_advance AFTER INSERT ON ${table}
    FOR EACH ROW EXECUTE FUNCTION ${table}_advance();`;
};

const STREAM_FOLLOWS = `
  BEGIN
    OLD.seq := OLD.seq + 1;
    IF (NEW = OLD AND EXISTS (
      SELECT FROM observations
       WHERE stream_id = OLD.id AND stream_seq = NEW.seq
    )) IS NOT TRUE THEN
      RAISE EXCEPTION 'stream % moves only by its next observation', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END`;

const STOP_FOLLOWS = `
  BEGIN
    IF OLD.released_at IS NULL AND NEW.released_by IS NOT NULL THEN
      OLD.released_at := NEW.released_at;
      OLD.released_by := NEW.released_by;
    END IF;
    IF NEW.released_at IS NULL OR NEW::text <> OLD::text THEN
      RAISE EXCEPTION 'stop % changes only by its one release', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END`;

const LINE_STARTS = `
    NEW.generation := 0;
    NEW.last_evaluated_at := NEW.created_at;
    NEW.last_action_generation := NULL;
    NEW.last_settle_generation := NULL;
    NEW.held := false;
    NEW.next_wake_at := NEW.created_at;
    NEW.clock_seen := '{}';
    NEW.closed_at := NULL;
    NEW.wake_attempted_at := NULL;`;

/**
 * A line is what its records add up to. Only a clock record consumes what is
 * due: any other keeps the wake it found, even one that is already past.
 */
const LINE_FOLLOWS = `
  DECLARE
    content record;
    written jsonb;
    decision jsonb;
    at timestamptz;
    wake timestamptz;
  BEGIN
    IF NEW.generation = OLD.generation THEN
      OLD.wake_attempted_at := NEW.wake_attempted_at;
      IF NEW::text = OLD::text THEN
        RETURN NEW;
      END IF;
    END IF;

    SELECT * INTO content FROM line_records
     WHERE line_id = OLD.id AND generation = OLD.generation + 1;
    written := content.record;
    at := written->>'evaluated_at';
    IF ((written->>'generation')::integer = NEW.generation
        AND written->>'line_id' = OLD.public_id
        AND written->>'prev' = OLD.head
        AND at >= OLD.last_evaluated_at
        AND OLD.closed_at IS NULL) IS NOT TRUE THEN
      RAISE EXCEPTION 'line % changes only by its next record', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;

    decision := written->'decision';
    wake := decision->>'wake_at';
    OLD.generation := NEW.generation;
    OLD.head := written->>'digest';
    OLD.memory := content.memory;
    OLD.last_evaluated_at := at;
    IF decision->>'action_commit' IS NOT NULL THEN
      OLD.last_action_generation := NEW.generation;
    END IF;
    IF content.settles THEN
      OLD.last_settle_generation := NEW.generation;
    END IF;
    IF written->'event'->>'type' = 'close' THEN
      OLD.closed_at := at;
    END IF;

    IF written->'event'->>'id_commit' IS NOT NULL THEN
      OLD.next_wake_at := LEAST(OLD.next_wake_at, wake);
      RETURN OLD;
    END IF;
    OLD.clock_seen := written->'seen';
    OLD.held := decision->>'status' = 'HELD';
    IF decision->>'status' <> 'CONTROL_INVALID' THEN
      OLD.next_wake_at := wake;
    ELSIF (OLD.next_wake_at > at) IS NOT TRUE THEN
      OLD.next_wake_at := at + interval '60 seconds';
    END IF;
    RETURN OLD;
  END`;

/**
 * What the database refuses whoever asks, by table. It lives beside the models
 * and not in a migration, so every sync and every test database has it.
 */
export const ROW_INVARIANTS: Record<string, string> = {
  observation_streams:
    following({ table: 'observation_streams', follow: STREAM_FOLLOWS }) +
    starting({ table: 'observation_streams', set: 'NEW.seq := 0;' }),
  observations:
    advancing({
      table: 'observations',
      advance: `UPDATE observation_streams SET seq = NEW.stream_seq
               WHERE id = NEW.stream_id`,
    }) +
    within({
      table: 'observations',
      parents: {
        stream_id: {
          of: 'observation_streams',
          copies: { observer_identity: 'observer_identity' },
        },
        withdraws_id: {
          of: 'observations',
          copies: { stream_id: 'stream_id' },
        },
      },
    }),
  line_kind_versions: immutable('line_kind_versions'),
  lines:
    following({ table: 'lines', follow: LINE_FOLLOWS }) +
    starting({ table: 'lines', set: LINE_STARTS }) +
    within({
      table: 'lines',
      parents: {
        kind_version_id: {
          of: 'line_kind_versions',
          copies: { key: 'kind_key' },
        },
      },
    }),
  line_records:
    advancing({
      table: 'line_records',
      advance: `UPDATE lines SET generation = NEW.generation
               WHERE id = NEW.line_id`,
    }) +
    within({ table: 'line_records', parents: { line_id: { of: 'lines' } } }),
  line_stops:
    following({ table: 'line_stops', follow: STOP_FOLLOWS }) +
    starting({
      table: 'line_stops',
      set: 'NEW.released_at := NULL; NEW.released_by := NULL;',
    }),
  line_watches:
    immutable('line_watches') +
    within({ table: 'line_watches', parents: { line_id: { of: 'lines' } } }),
};

/** The `afterSync` of a table held here. One statement batch, so atomic. */
export const applyRowInvariants = async (model: ModelCtor): Promise<void> => {
  await model.sequelize!.query(ROW_INVARIANTS[model.tableName]);
};
