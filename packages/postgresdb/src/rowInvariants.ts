import type { ModelCtor } from '@ttoss/postgresdb';

import { erasing, REDACTED } from './contentErasure';
import { END_OF_FUNCTION } from './endOfFunction';
import {
  SUPERVISION_AT_REST,
  SUPERVISION_ENDED,
  SUPERVISION_HOLDS,
  SUPERVISION_NEXT,
} from './supervisionFold';

/** Names the project being deleted: only then may a row held here go. */
export const DELETING_PROJECT_SETTING = 'control.deleting_project';

const GOES_WITH_PROJECT = `OLD.project_id::text =
  current_setting('${DELETING_PROJECT_SETTING}', true)`;

type Erased = Parameters<typeof erasing>[0];

type Kept = {
  table: string;
  /** When a row may be deleted. */
  goes?: string;
};

const keep = (args: Kept & { on: string }): string => {
  const { table, on, goes = GOES_WITH_PROJECT } = args;
  const refuse = args.goes ? `${table}_refuse` : 'refuse_row_change';
  return `
  CREATE OR REPLACE FUNCTION ${refuse}() RETURNS trigger AS $$
  BEGIN
    IF TG_OP = 'DELETE' THEN
      IF ${goes} THEN
        RETURN OLD;
      END IF;
    END IF;
    RAISE EXCEPTION '% on % is refused: its rows are kept as written',
      TG_OP, TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END ${END_OF_FUNCTION}
  CREATE OR REPLACE TRIGGER ${table}_kept BEFORE ${on} ON ${table}
    FOR EACH ROW EXECUTE FUNCTION ${refuse}();
  CREATE OR REPLACE TRIGGER ${table}_not_truncated BEFORE TRUNCATE ON ${table}
    FOR EACH STATEMENT EXECUTE FUNCTION ${refuse}();`;
};

const immutable = (args: Kept): string => {
  return keep({ ...args, on: 'UPDATE OR DELETE' });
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
const following = (args: Kept & { follow: string }): string => {
  const { table, follow } = args;
  return `${keep({ ...args, on: 'DELETE' })}
  CREATE OR REPLACE FUNCTION ${table}_follow() RETURNS trigger AS $$
  ${follow} ${END_OF_FUNCTION}
  CREATE OR REPLACE TRIGGER ${table}_follow BEFORE UPDATE ON ${table}
    FOR EACH ROW EXECUTE FUNCTION ${table}_follow();`;
};

/** Each of `erased` goes alone, the first that is asked for. */
const onlyErased = (...erased: Erased[]): string => {
  return `
  BEGIN ${erased.map(erasing).join('')}
    RAISE EXCEPTION 'UPDATE on % is refused: its rows are kept as written',
      TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
  END`;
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
  erased: Erased[];
}): string => {
  const { table, number, of, parent, counter, erased } = args;
  return `${following({ table, follow: onlyErased(...erased) })}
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
  BEGIN ${erasing({ keys: ['subject', 'observer_identity'] })}
    ${erasing({ keys: ['observer_identity'] })}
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

/** Whoever made it or released it, and why, may each be forgotten. */
const releaseFollows = (creator: string[]): string => {
  return `
  BEGIN ${erasing({ content: ['reason'] })}
    ${erasing({ content: creator })}
    ${erasing({ content: ['released_by'] })}
    IF OLD.released_at IS NULL AND NEW.released_by IS NOT NULL THEN
      OLD.released_at := NEW.released_at;
      OLD.released_by := NEW.released_by;
    END IF;
    IF NEW.released_at IS NULL OR NEW::text <> OLD::text THEN
      RAISE EXCEPTION '% % changes only by its one release',
        TG_TABLE_NAME, OLD.id USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN NEW;
  END`;
};

/** A subject, or what is read, goes with the last content found by it. */
const hasRecordsLeft = (supervision: string): string => {
  return `EXISTS (
    SELECT FROM supervision_records
     WHERE supervision_id = ${supervision} AND salts IS NOT NULL)`;
};

const isErased = (supervision: string): string => {
  return `EXISTS (
    SELECT FROM supervisions
     WHERE id = ${supervision} AND content_redacted_at IS NOT NULL)`;
};

/** A generated column, which has no value yet in `NEW`. */
const TIMED = 'OLD.evaluated_at := NEW.evaluated_at;';

/**
 * One content of a record, with its salt. Nobody decides by it any more, so the
 * rest may stay: the supervision is erased first, and says when and by whom.
 */
const ofOneRecord = (content: string): Erased => {
  return {
    content: [content],
    marks: `
      IF NOT ${isErased('OLD.supervision_id')} THEN
        RAISE EXCEPTION 'supervision % still decides by its records',
          OLD.supervision_id USING ERRCODE = 'restrict_violation';
      END IF;
      OLD.salts := (OLD.salts::jsonb - '${content}')::json; ${TIMED}`,
  };
};

const RECORD_CONTENTS = ['event_id', 'input', 'principal', 'action', 'memory'];

const SUPERVISION_FOLLOWS = `
  DECLARE
    after supervisions;
  BEGIN ${erasing({
    content: ['config', 'config_salt', 'creator', 'creator_salt', 'memory'],
    marks: `
      -- expand-contract: 2026-12-28-supervision-content-erasable
      IF OLD.creator_commitment IS NULL AND OLD.creator IS NOT NULL THEN
        IF NEW.creator_commitment IS NULL THEN
          RAISE EXCEPTION 'supervision % keeps what commits to its creator',
            OLD.id USING ERRCODE = 'restrict_violation';
        END IF;
        OLD.creator_commitment := NEW.creator_commitment;
      END IF;${REDACTED}`,
    then: 'NEW := supervisions_ended(NEW);',
  })}
    ${erasing({
      keys: ['subject'],
      marks: `
      IF OLD.content_redacted_at IS NULL OR ${hasRecordsLeft('OLD.id')} THEN
        RAISE EXCEPTION 'supervision % has content left', OLD.id
          USING ERRCODE = 'restrict_violation';
      END IF;`,
    })}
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

const OBSERVER = [
  'observer_type',
  'observer_id',
  'observer_identity',
  'observer_salt',
  'idempotency_key',
];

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
      erased: [
        {
          content: [
            'value_salt',
            'value',
            'revision',
            'causation',
            ...OBSERVER,
          ],
          marks: REDACTED,
        },
        // The digest is of the observer too, by the salt that stays.
        { content: OBSERVER, keys: ['request_digest'] },
      ],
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
  supervision_kind_versions: immutable({ table: 'supervision_kind_versions' }),
  supervisions:
    SUPERVISION_AT_REST +
    SUPERVISION_NEXT +
    SUPERVISION_ENDED +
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
      erased: [
        { content: ['salts', ...RECORD_CONTENTS], marks: REDACTED + TIMED },
        ...RECORD_CONTENTS.map(ofOneRecord),
      ],
    }) +
    within({
      table: 'supervision_records',
      parents: {
        supervision_id: { of: 'supervisions', where: IS_OF_THE_SUPERVISION },
      },
    }),
  action_stops:
    following({
      table: 'action_stops',
      follow: releaseFollows(['created_by', 'idempotency_key']),
    }) +
    starting({
      table: 'action_stops',
      set: 'NEW.released_at := NULL; NEW.released_by := NULL;',
    }),
  legal_holds:
    following({
      table: 'legal_holds',
      goes: `${GOES_WITH_PROJECT} AND OLD.released_at IS NOT NULL`,
      follow: releaseFollows(['created_by']),
    }) +
    starting({
      table: 'legal_holds',
      set: 'NEW.released_at := NULL; NEW.released_by := NULL;',
    }),
  supervision_watches:
    following({
      table: 'supervision_watches',
      goes: `${GOES_WITH_PROJECT} OR (${isErased('OLD.supervision_id')}
        AND NOT ${hasRecordsLeft('OLD.supervision_id')})`,
      follow: onlyErased({
        keys: ['observer_identity'],
        marks: `
      IF NOT ${isErased('OLD.supervision_id')} THEN
        RAISE EXCEPTION 'supervision % still wakes by its watches',
          OLD.supervision_id USING ERRCODE = 'restrict_violation';
      END IF;`,
      }),
    }) +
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
