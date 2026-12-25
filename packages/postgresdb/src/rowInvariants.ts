import type { ModelCtor } from '@ttoss/postgresdb';

/** Names the project being deleted: only then may a row held here go. */
export const DELETING_PROJECT_SETTING = 'control.deleting_project';

/**
 * Every function here reads the tables of the schema it was created in, never
 * a temporary one of the same name: `applyRowInvariants` sets that path.
 */
const END_OF_FUNCTION = '$$ LANGUAGE plpgsql SET search_path FROM CURRENT;';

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
  END ${END_OF_FUNCTION}`;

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
  END ${END_OF_FUNCTION}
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
  END ${END_OF_FUNCTION}
  CREATE OR REPLACE TRIGGER ${table}_within AFTER INSERT ON ${table}
    FOR EACH ROW EXECUTE FUNCTION ${table}_within();`;
};

/** A table with an update of its own, which `follow` checks and completes. */
const following = (args: { table: string; follow: string }): string => {
  const { table, follow } = args;
  return `${keep({ table, on: 'DELETE' })}
  CREATE OR REPLACE FUNCTION ${table}_follow() RETURNS trigger AS $$
  ${follow} ${END_OF_FUNCTION}
  CREATE OR REPLACE TRIGGER ${table}_follow BEFORE UPDATE ON ${table}
    FOR EACH ROW EXECUTE FUNCTION ${table}_follow();`;
};

/**
 * Inserting the row moves the `counter` of its parent by one, to its own
 * `number`. The trigger of the parent judges the move.
 */
const advancing = (args: {
  table: string;
  number: string;
  of: string;
  parent: string;
  counter: string;
}): string => {
  const { table, number, of, parent, counter } = args;
  return `${immutable(table)}
  CREATE OR REPLACE FUNCTION ${table}_advance() RETURNS trigger AS $$
  BEGIN
    UPDATE ${of} SET ${counter} = NEW.${number}
     WHERE id = NEW.${parent} AND ${counter} = NEW.${number} - 1;
    IF NOT FOUND THEN
      RAISE EXCEPTION '${table}.${number} % is not the next', NEW.${number}
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NULL;
  END ${END_OF_FUNCTION}
  CREATE OR REPLACE TRIGGER ${table}_advance AFTER INSERT ON ${table}
    FOR EACH ROW EXECUTE FUNCTION ${table}_advance();`;
};

/** An observation counts. A sweep says that all who watch the stream have read. */
const STREAM_FOLLOWS = `
  BEGIN
    IF NEW.moved_at IS NULL THEN
      OLD.moved_at := NULL;
      IF NEW = OLD THEN
        RETURN NEW;
      END IF;
    END IF;
    OLD.last_seq := OLD.last_seq + 1;
    IF (NEW = OLD AND EXISTS (
      SELECT FROM observations
       WHERE stream_id = OLD.id AND stream_seq = NEW.last_seq
    )) IS NOT TRUE THEN
      RAISE EXCEPTION 'stream % moves only by its next observation', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END`;

/**
 * Apart from what `follow` checks, so that it stays when a release that does
 * not know `moved_at` is deployed again. It fires after it, by its name. No
 * `WHEN`: Postgres refuses to alter a column that one names.
 */
const STREAM_MOVES = `
  CREATE OR REPLACE FUNCTION observation_streams_move() RETURNS trigger AS $$
  BEGIN
    IF NEW.last_seq <> OLD.last_seq THEN
      NEW.moved_at := COALESCE(OLD.moved_at, clock_timestamp());
    END IF;
    RETURN NEW;
  END ${END_OF_FUNCTION}
  CREATE OR REPLACE TRIGGER observation_streams_move
    BEFORE UPDATE ON observation_streams FOR EACH ROW
    EXECUTE FUNCTION observation_streams_move();`;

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

const SUPERVISION_STARTS = `
    NEW.generation := 0;
    NEW.last_evaluated_at := NEW.created_at;
    NEW.status := NULL;
    NEW.changed_generation := 0;
    NEW.last_action_generation := NULL;
    NEW.last_settle_generation := NULL;
    NEW.action_until := NULL;
    NEW.review_generation := NULL;
    NEW.stuck_generation := NULL;
    NEW.held := false;
    NEW.next_wake_at := (
      SELECT NEW.created_at
        FROM supervision_kind_versions kind, json_each(kind.content->'events')
       WHERE kind.id = NEW.kind_version_id AND value->>'class' = 'clock'
    );
    NEW.seen_by_clock := '{}';
    NEW.seen_count := 0;
    NEW.closed_at := NULL;
    NEW.wake_attempted_at := NULL;`;

/**
 * A supervision is what its records add up to. Only a clock record consumes
 * what is due: any other keeps the wake it found, even one that is already
 * past.
 */
const SUPERVISION_FOLLOWS = `
  DECLARE
    content record;
    written jsonb;
    decision jsonb;
    status text;
    moved boolean;
    at timestamptz;
    wake timestamptz;
  BEGIN
    IF NEW.generation = OLD.generation THEN
      OLD.wake_attempted_at := NEW.wake_attempted_at;
      IF NEW::text = OLD::text THEN
        RETURN NEW;
      END IF;
    END IF;

    SELECT * INTO content FROM supervision_records
     WHERE supervision_id = OLD.id AND generation = OLD.generation + 1;
    written := content.record;
    at := written->>'evaluated_at';
    IF ((written->>'generation')::integer = NEW.generation
        AND written->>'supervision_id' = OLD.public_id
        AND written->>'prev' = OLD.head
        AND at >= OLD.last_evaluated_at
        AND OLD.closed_at IS NULL) IS NOT TRUE THEN
      RAISE EXCEPTION 'supervision % changes only by its next record', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;

    decision := written->'decision';
    status := decision->>'status';
    wake := decision->>'wake_at';
    OLD.generation := NEW.generation;
    OLD.head := written->>'digest';
    OLD.status := status;
    moved := EXISTS (
      SELECT FROM unnest(ARRAY['state', 'entered_at', 'open_action']) AS key
       WHERE OLD.memory->>key IS DISTINCT FROM content.memory->>key
    );
    IF OLD.memory::jsonb <> content.memory::jsonb THEN
      OLD.changed_generation := NEW.generation;
    END IF;
    OLD.memory := content.memory;
    OLD.last_evaluated_at := at;
    IF decision->>'action_commitment' IS NOT NULL THEN
      OLD.last_action_generation := NEW.generation;
      OLD.action_until := content.action_until;
    ELSIF moved THEN
      OLD.action_until := NULL;
    END IF;
    IF status = 'REVIEW' THEN
      OLD.review_generation := NEW.generation;
    ELSIF moved OR status NOT IN ('WAIT', 'HELD', 'CONTROL_INVALID') THEN
      OLD.review_generation := NULL;
    END IF;
    IF content.settles THEN
      OLD.last_settle_generation := NEW.generation;
    END IF;
    IF written->'event'->>'type' = 'close' THEN
      OLD.closed_at := at;
      OLD.stuck_generation := NULL;
    END IF;

    IF written->'event'->>'id_commitment' IS NOT NULL THEN
      OLD.next_wake_at := LEAST(OLD.next_wake_at, wake);
      RETURN OLD;
    END IF;
    OLD.seen_by_clock := written->'seen';
    OLD.seen_count := (
      SELECT count(*) FROM jsonb_object_keys(OLD.seen_by_clock)
    );
    IF status NOT IN ('HELD', 'CONTROL_INVALID') THEN
      OLD.stuck_generation := NULL;
    ELSIF OLD.stuck_generation IS NULL OR OLD.held <> (status = 'HELD') THEN
      OLD.stuck_generation := NEW.generation;
    END IF;
    OLD.held := status = 'HELD';
    IF status <> 'CONTROL_INVALID' THEN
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
    STREAM_MOVES +
    starting({
      table: 'observation_streams',
      set: 'NEW.last_seq := 0; NEW.moved_at := NULL;',
    }),
  observations:
    advancing({
      table: 'observations',
      number: 'stream_seq',
      of: 'observation_streams',
      parent: 'stream_id',
      counter: 'last_seq',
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
  supervision_kind_versions: immutable('supervision_kind_versions'),
  supervisions:
    following({ table: 'supervisions', follow: SUPERVISION_FOLLOWS }) +
    starting({ table: 'supervisions', set: SUPERVISION_STARTS }) +
    within({
      table: 'supervisions',
      parents: {
        kind_version_id: {
          of: 'supervision_kind_versions',
          copies: { key: 'kind_key' },
        },
      },
    }),
  supervision_records:
    advancing({
      table: 'supervision_records',
      number: 'generation',
      of: 'supervisions',
      parent: 'supervision_id',
      counter: 'generation',
    }) +
    within({
      table: 'supervision_records',
      parents: { supervision_id: { of: 'supervisions' } },
    }),
  action_stops:
    following({ table: 'action_stops', follow: STOP_FOLLOWS }) +
    starting({
      table: 'action_stops',
      set: 'NEW.released_at := NULL; NEW.released_by := NULL;',
    }),
  supervision_watches:
    immutable('supervision_watches') +
    within({
      table: 'supervision_watches',
      parents: { supervision_id: { of: 'supervisions' } },
    }),
};

/** The `afterSync` of a table held here. One statement batch, so atomic. */
export const applyRowInvariants = async (model: ModelCtor): Promise<void> => {
  await model.sequelize!.query(
    `SELECT set_config(
       'search_path', quote_ident(current_schema()) || ', pg_temp', true);
     ${ROW_INVARIANTS[model.tableName]}`
  );
};
