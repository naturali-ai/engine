import type { JsonObject } from '@naturali/control';

import { db } from '../db';
import { isLockNotAvailable } from './databaseErrorCode';
import type { Transaction } from './dbTransaction';
import { MAX_SEEN } from './supervisionInputs';
import type { SupervisionRow } from './supervisions';

/**
 * When a supervision is due: its time came, a stream it watches moved past what
 * the clock saw, or what held its actions is over. Each is a state of the row,
 * so it holds until a record of the clock ends it, whoever fails meanwhile.
 */

/** Of `stream`, what the clock of `supervision` did not see yet. */
const UNSEEN = `stream.last_seq > COALESCE(
  (supervision.seen_by_clock->>stream.public_id)::integer,
  CASE WHEN supervision.seen_count < ${MAX_SEEN} THEN 0 ELSE stream.last_seq END)`;

/** Who watches `stream` and is behind it. */
const BEHIND = `supervision_watches watch
  JOIN supervisions supervision ON supervision.id = watch.supervision_id
 WHERE watch.project_id = stream.project_id
   AND watch.subject = stream.subject AND watch.name = stream.name
   AND supervision.closed_at IS NULL AND ${UNSEEN}`;

/** As many streams as one statement settles. */
const SETTLED_AT_ONCE = 5000;

/** For each stream being recorded. Longer than it, none is settled this time. */
const SETTLE_WAIT = '100ms';

const orNull = async <T>(lock: () => Promise<T>): Promise<T | null> => {
  try {
    return await lock();
  } catch (error) {
    if (isLockNotAvailable(error)) return null;
    throw error;
  }
};

/**
 * Settles each stream that all who watch it have read, so that a search looks
 * only at what moved since. One that moved after it was checked is left: that
 * reading may be new to somebody. Who is created meanwhile is due anyway. Cut
 * short, it settles none, and the search finds the same.
 */
export const settleStreams = async (): Promise<void> => {
  await orNull(() => {
    // One batch: it ends by itself, whether or not its client is still there.
    return db.sequelize.query(
      `SET LOCAL lock_timeout = '${SETTLE_WAIT}';
       WITH checked AS MATERIALIZED (
           SELECT stream.id, stream.last_seq FROM observation_streams stream
            WHERE stream.moved_at IS NOT NULL
              AND NOT EXISTS (SELECT FROM ${BEHIND})
            LIMIT ${SETTLED_AT_ONCE}
         )
         UPDATE observation_streams stream SET moved_at = NULL FROM checked
          WHERE stream.id = checked.id AND stream.last_seq = checked.last_seq`
    );
  });
};

/**
 * All that is due, once for each way it is, and since when.
 *
 * What was held goes project by project, and `OFFSET 0` keeps the planner to it:
 * it counts the held too late, and would try each of them against each project.
 */
const DUE = `
  SELECT id, next_wake_at AS since FROM supervisions
   WHERE closed_at IS NULL AND next_wake_at <= statement_timestamp()
  UNION ALL
  SELECT supervision.id,
         GREATEST(stop.last_release, supervision.last_evaluated_at)
    FROM (
      SELECT DISTINCT project_id FROM supervisions
       WHERE closed_at IS NULL AND held
    ) project JOIN projects
      ON projects.id = project.project_id AND projects.paused_at IS NULL
    CROSS JOIN LATERAL (
      SELECT max(released_at) AS last_release,
             bool_and(released_at IS NOT NULL) AS over
        FROM action_stops WHERE project_id = project.project_id
    ) stop CROSS JOIN LATERAL (
      SELECT id, last_evaluated_at FROM supervisions
       WHERE project_id = project.project_id AND closed_at IS NULL AND held
      OFFSET 0
    ) supervision
   WHERE stop.over IS NOT FALSE
  UNION ALL
  SELECT behind.id, GREATEST(stream.moved_at, behind.last_evaluated_at)
    FROM observation_streams stream CROSS JOIN LATERAL (
      SELECT supervision.id, supervision.last_evaluated_at FROM ${BEHIND}
    ) behind
   WHERE stream.moved_at IS NOT NULL`;

/** For a list of supervisions: whether the clock finds this one. */
export const IS_DUE = `("Supervision"."id" IN (SELECT id FROM (${DUE}) due))`;

export type Due = {
  id: number;
  public_id: string;
  project_id: number;
  /** For how long the one due the longest is, of all and not only of these. */
  most_late_ms: number;
  /** How many are due. */
  due: number;
  /** As the database writes it: a date of ours would lose its microseconds. */
  wake_attempted_at: string | null;
};

/** Projects take turns, and in each the one tried longest ago goes first. */
export const findDue = async (args: { limit: number }): Promise<Due[]> => {
  const [rows] = await db.sequelize.query(
    `WITH due AS (
       ${DUE}
     ), since AS (
       SELECT id, min(since) AS since FROM due GROUP BY id
     )
     SELECT id, public_id, project_id,
            wake_attempted_at::text AS wake_attempted_at,
            round(extract(epoch FROM statement_timestamp() - min(since) OVER ())
              * 1000)::float AS most_late_ms,
            count(*) OVER ()::integer AS due
       FROM supervisions JOIN since USING (id)
      ORDER BY row_number() OVER (
          PARTITION BY project_id ORDER BY wake_attempted_at NULLS FIRST, id
        ), wake_attempted_at NULLS FIRST, id
      LIMIT :limit`,
    { replacements: args }
  );
  return rows as Due[];
};

/**
 * Whether this process is the one that tries it now. A supervision somebody
 * holds is left for the next round: waiting would stop the whole search.
 */
export const claimDue = async (row: Due): Promise<boolean> => {
  const answer = await orNull(() => {
    return db.sequelize.query(
      `UPDATE supervisions SET wake_attempted_at = clock_timestamp()
        WHERE id = (
          SELECT id FROM supervisions
           WHERE id = :id
             AND wake_attempted_at IS NOT DISTINCT FROM :attempted::timestamptz
             FOR NO KEY UPDATE NOWAIT
        ) RETURNING id`,
      { replacements: { id: row.id, attempted: row.wake_attempted_at } }
    );
  });
  return answer !== null && answer[0].length > 0;
};

/** As many streams as a cause names. The record says all it saw. */
const NAMED_STREAMS = 16;

/** Why the supervision is due, or null if it is not. The caller holds it. */
export const causeOf = async (args: {
  current: SupervisionRow;
  stop: { id: string } | null;
  now: Date;
  transaction: Transaction;
}): Promise<JsonObject | null> => {
  const { current, stop, now, transaction } = args;
  const { id, nextWakeAt, held } = current;
  const [rows] = await db.sequelize.query(
    `SELECT stream.public_id FROM observation_streams stream
      CROSS JOIN ${BEHIND} AND supervision.id = :id
      ORDER BY stream.id LIMIT ${NAMED_STREAMS}`,
    { replacements: { id }, transaction }
  );
  const streams = (rows as { public_id: string }[]).map((row) => {
    return row.public_id;
  });
  const cause: JsonObject = {
    ...(nextWakeAt && nextWakeAt <= now && { due: nextWakeAt.toISOString() }),
    ...(streams.length > 0 && { streams }),
    ...(held && stop === null && { released: true }),
  };
  return Object.keys(cause).length > 0 ? cause : null;
};
