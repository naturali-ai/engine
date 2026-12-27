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

type Parent = {
  of: string;
  /** What is the same in both, as its column: ours. */
  copies?: Record<string, string>;
  /** What else holds between it and `NEW`, and how a refusal says so. */
  where?: { sql: string; says: string };
};

/**
 * Each column names a row of the same project, or that project could not be
 * deleted. Checked after the insert, when a parent in the same statement or
 * just committed is visible, and only then: a content may be erased later.
 */
const within = (args: {
  table: string;
  parents: Record<string, Parent>;
}): string => {
  const { table, parents } = args;
  const checks = Object.entries(parents).map(([column, parent]) => {
    const { of, copies, where } = parent;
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
       ${where ? `AND (${where.sql})` : ''}
    ) THEN
      RAISE EXCEPTION '${table}.${column} names no row with the same ${same.join(', ')}${where ? `, or ${where.says}` : ''}'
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

/** Which reading may be withdrawn is for the writer to say, as is its time. */
const IS_WITHDRAWAL_OF = {
  sql: `withdraws_id IS NULL AND num_nonnulls(
      NEW.value, NEW.revision, NEW.valid_until, NEW.causation) = 0`,
  says: 'it is no reading, or is withdrawn with something else said',
};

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

/**
 * A supervision is what its records add up to, from `at_rest` on by `next`.
 * Each trigger keeps the row there, and an audit asks `holds` whether it is.
 * `STABLE`: all that an audit reads is of one snapshot.
 */
const SUPERVISION_AT_REST = `
  CREATE OR REPLACE FUNCTION supervisions_at_rest(it supervisions)
  RETURNS supervisions STABLE AS $$
  BEGIN
    it.generation := 0;
    it.last_evaluated_at := it.created_at;
    it.status := NULL;
    it.changed_generation := 0;
    it.last_action_generation := NULL;
    it.last_settle_generation := NULL;
    it.action_until := NULL;
    it.review_generation := NULL;
    it.stuck_generation := NULL;
    it.held := false;
    it.next_wake_at := (
      SELECT it.created_at
        FROM supervision_kind_versions kind, json_each(kind.content->'events')
       WHERE kind.id = it.kind_version_id AND value->>'class' = 'clock'
    );
    it.seen_by_clock := '{}';
    it.seen_count := 0;
    it.closed_at := NULL;
    it.wake_attempted_at := NULL;
    RETURN it;
  END ${END_OF_FUNCTION}`;

/**
 * `NULL` where no record follows. A change here makes an audit refuse the rows
 * that hold what it decided before: a migration must fold them again.
 */
const SUPERVISION_NEXT = `
  CREATE OR REPLACE FUNCTION supervisions_next(it supervisions)
  RETURNS supervisions STABLE AS $$
  DECLARE
    content record;
    written jsonb;
    decision jsonb;
    status text;
    moved boolean;
    at timestamptz;
    wake timestamptz;
  BEGIN
    SELECT * INTO content FROM supervision_records
     WHERE supervision_id = it.id AND generation = it.generation + 1;
    written := content.record;
    at := written->>'evaluated_at';
    IF ((written->>'generation')::integer = it.generation + 1
        AND written->>'supervision_id' = it.public_id
        AND written->>'prev' = it.head
        AND at >= it.last_evaluated_at
        AND it.closed_at IS NULL) IS NOT TRUE THEN
      RETURN NULL;
    END IF;

    decision := written->'decision';
    status := decision->>'status';
    wake := decision->>'wake_at';
    it.generation := it.generation + 1;
    it.head := written->>'digest';
    it.status := status;
    moved := EXISTS (
      SELECT FROM unnest(ARRAY['state', 'entered_at', 'open_action']) AS key
       WHERE it.memory->>key IS DISTINCT FROM content.memory->>key
    );
    IF it.memory::jsonb <> content.memory::jsonb THEN
      it.changed_generation := it.generation;
    END IF;
    it.memory := content.memory;
    it.last_evaluated_at := at;
    IF decision->>'action_commitment' IS NOT NULL THEN
      it.last_action_generation := it.generation;
      it.action_until := (decision->>'action_until')::timestamptz;
    ELSIF moved THEN
      it.action_until := NULL;
    END IF;
    IF decision->>'meaning' = 'calls' THEN
      it.review_generation := it.generation;
    ELSIF decision->>'meaning' = 'answers'
        OR decision->>'state_from' <> decision->>'state_to' THEN
      it.review_generation := NULL;
    END IF;
    IF decision->>'effect' = 'settles' THEN
      it.last_settle_generation := it.generation;
    END IF;
    IF written->'event'->>'type' = 'close' THEN
      it.closed_at := at;
      it.stuck_generation := NULL;
    END IF;

    IF written->'event'->>'id_commitment' IS NOT NULL THEN
      -- Only the clock consumes what is due, even what is already past.
      it.next_wake_at := LEAST(it.next_wake_at, wake);
      RETURN it;
    END IF;
    it.next_wake_at := wake;
    it.seen_by_clock := written->'seen';
    it.seen_count := (
      SELECT count(*) FROM jsonb_object_keys(it.seen_by_clock)
    );
    IF status NOT IN ('HELD', 'CONTROL_INVALID') THEN
      it.stuck_generation := NULL;
    ELSIF it.stuck_generation IS NULL OR it.held <> (status = 'HELD') THEN
      it.stuck_generation := it.generation;
    END IF;
    it.held := status = 'HELD';
    RETURN it;
  END ${END_OF_FUNCTION}`;

/** Whether `kept`, begun as `given`, is what all its records add up to. */
const SUPERVISION_HOLDS = `
  CREATE OR REPLACE FUNCTION supervisions_holds(kept supervisions, given jsonb)
  RETURNS boolean STABLE AS $$
  DECLARE
    it supervisions;
    after supervisions := jsonb_populate_record(kept, given);
  BEGIN
    after := supervisions_at_rest(after);
    WHILE after.id IS NOT NULL LOOP
      it := after;
      after := supervisions_next(it);
    END LOOP;
    it.wake_attempted_at := kept.wake_attempted_at;
    RETURN to_jsonb(it) = to_jsonb(kept);
  END ${END_OF_FUNCTION}`;

const SUPERVISION_FOLLOWS = `
  DECLARE
    after supervisions;
  BEGIN
    IF NEW.generation = OLD.generation THEN
      OLD.wake_attempted_at := NEW.wake_attempted_at;
      IF NEW::text = OLD::text THEN
        RETURN NEW;
      END IF;
    END IF;
    after := supervisions_next(OLD);
    IF (after.generation = NEW.generation) IS NOT TRUE THEN
      RAISE EXCEPTION 'supervision % changes only by its next record', OLD.id
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN after;
  END`;

/**
 * The replay reads the column, and the clock is told by the record. The
 * evaluator keeps out a server of a version that does not know the kind's.
 */
const IS_OF_THE_SUPERVISION = {
  sql: `(NEW.event_id IS NULL) =
      (NEW.record->'event'->>'id_commitment' IS NULL)
    AND NEW.record->'versions'->>'evaluator' = (
      SELECT content->>'evaluator' FROM supervision_kind_versions
       WHERE id = supervisions.kind_version_id)`,
  says: 'the record is of an actor by its event_id or its id_commitment alone, or of another evaluator than the kind',
};

/**
 * The time a record says, for a generated column. `IMMUTABLE` holds because only
 * the one form the core writes passes, and no zone is named: a session can give
 * `Z` and `UTC` another meaning.
 */
export const CANONICAL_TIME = `
  CREATE OR REPLACE FUNCTION canonical_time(value text)
  RETURNS timestamptz IMMUTABLE AS $$
  BEGIN
    IF (length(value) = 24 AND value = to_char(left(value, 23)::timestamp,
          'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) IS NOT TRUE THEN
      RAISE EXCEPTION '% is no time of a record', value
        USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN (left(value, 23) || '+00')::timestamptz;
  END ${END_OF_FUNCTION}`;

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
          where: IS_WITHDRAWAL_OF,
        },
      },
    }),
  supervision_kind_versions: immutable('supervision_kind_versions'),
  supervisions:
    SUPERVISION_AT_REST +
    SUPERVISION_NEXT +
    SUPERVISION_HOLDS +
    following({ table: 'supervisions', follow: SUPERVISION_FOLLOWS }) +
    starting({
      table: 'supervisions',
      set: 'NEW := supervisions_at_rest(NEW);',
    }) +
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
    CANONICAL_TIME +
    advancing({
      table: 'supervision_records',
      number: 'generation',
      of: 'supervisions',
      parent: 'supervision_id',
      counter: 'generation',
    }) +
    within({
      table: 'supervision_records',
      parents: {
        supervision_id: { of: 'supervisions', where: IS_OF_THE_SUPERVISION },
      },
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
