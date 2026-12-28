import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import type { RecordedPrincipal } from './principals';
import { isUnderLegalHold, type ProjectRef } from './projectHold';
import {
  eraseInProject,
  eraseObservations,
  eraseRecords,
  eraseSupervision,
  type Erasing,
  supervisionsHeld,
} from './supervisionErasure';

/**
 * What the supervisions of a project keep past its retention window, but for
 * what an open one, or one closed within it, still stands on.
 */

type Sweep = ProjectRef & {
  principal: RecordedPrincipal;
  cutoff: Date;
  batchSize: number;
};

/**
 * Of each supervision, from the first record on: never its last, which has its
 * memory, nor any from an action that may still be done.
 *
 * deferred: like the search for observations, it passes over what is erased
 * already, once a day. Past some 10 million rows of a project, index what is not.
 */
const DUE_RECORDS = `
  SELECT supervision_id, max(generation) AS through FROM (
    SELECT record.supervision_id, record.generation
      FROM supervisions it
      JOIN supervision_records record ON record.supervision_id = it.id
     WHERE it.project_id = :projectId AND it.content_redacted_at IS NULL
       AND record.content_redacted_at IS NULL
       AND record.evaluated_at < :cutoff
       AND record.generation < it.generation
       AND (it.action_until > statement_timestamp()
            AND record.generation >= it.last_action_generation) IS NOT TRUE
       AND (record.supervision_id, record.generation) > (:supervision_id, :through)
     ORDER BY 1, 2 LIMIT :limit
  ) due GROUP BY 1 ORDER BY 1`;

/** Its observer read the same again before the window. */
const readAgain = (revision: string): string => {
  return `(SELECT true FROM observations later
            WHERE later.stream_id = reading.stream_id AND ${revision}
              AND later.stream_seq > reading.stream_seq
              AND later.withdraws_id IS NULL AND later.recorded_at < :cutoff
              AND later.observer_type = reading.observer_type
              AND later.observer_id = reading.observer_id
              AND later.observer_kind = reading.observer_kind
            ORDER BY later.stream_seq LIMIT 1)`;
};

/**
 * The next observations from before the window, and which of them no decision
 * within it read, nor any will: read again, or of no supervision that is left,
 * as each has a watch on every subject it reads, and reads nothing recorded
 * before it was opened. So whoever decides meanwhile is not held off. One
 * condition for both cases of the revision would use the index of neither.
 */
const AGED_OBSERVATIONS = `
  WITH aged AS (
    SELECT id, stream_id, recorded_at, public_id,
           COALESCE(withdraws_id, id) AS reading_id
      FROM observations
     WHERE project_id = :projectId AND content_redacted_at IS NULL
       AND recorded_at < :cutoff
       AND (recorded_at, public_id) > (:recorded_at::timestamptz, :public_id)
     ORDER BY recorded_at, public_id LIMIT :limit
  )
  SELECT aged.id, aged.stream_id, aged.public_id,
         aged.recorded_at::text AS recorded_at,
         (reading.content_redacted_at IS NOT NULL
           OR COALESCE(
             ${readAgain('later.revision = reading.revision')},
             reading.revision IS NULL AND ${readAgain('later.revision IS NULL')},
             false)
           OR NOT EXISTS (
             SELECT FROM supervision_watches watch
              WHERE watch.project_id = stream.project_id
                AND watch.subject = stream.subject
                AND watch.name = stream.name)) AS due
    FROM aged
    JOIN observations reading ON reading.id = aged.reading_id
    JOIN observation_streams stream ON stream.id = aged.stream_id
   ORDER BY aged.recorded_at, aged.public_id`;

/**
 * Batch after batch, each from where the one before ended and in a transaction
 * of its own: who waits for the project waits for one. A hold ends it.
 */
const drain = async <T extends object>(args: {
  sweep: Sweep;
  from: T;
  erase: (batch: Erasing & { from: T }) => Promise<T | undefined>;
}): Promise<void> => {
  const { sweep, erase } = args;
  const { projectId } = sweep;
  for (let from: T | undefined = args.from; from;) {
    const reached: T = from;
    from = await eraseInProject({
      ...sweep,
      erase: async (erasing) => {
        const { transaction } = erasing;
        if (await isUnderLegalHold({ projectId, transaction }))
          return undefined;
        return erase({ ...erasing, from: reached });
      },
    });
  }
};

const eraseDueRecords = (sweep: Sweep): Promise<void> => {
  const { projectId, cutoff, batchSize: limit } = sweep;
  return drain({
    sweep,
    from: { supervision_id: 0, through: 0 },
    erase: async ({ from, ...erasing }) => {
      const [found] = await db.sequelize.query(DUE_RECORDS, {
        replacements: { projectId, cutoff, limit, ...from },
        transaction: erasing.transaction,
      });
      const due = found as (typeof from)[];
      for (const { supervision_id: supervisionId, through } of due) {
        await eraseRecords({ ...erasing, supervisionId, through });
      }
      return due.at(-1);
    },
  });
};

/** Each has one record left, so a batch of them is no longer than the others. */
const eraseDueSupervisions = (sweep: Sweep): Promise<void> => {
  const { projectId, cutoff, batchSize: limit } = sweep;
  return drain({
    sweep,
    from: {},
    erase: async ({ from, ...erasing }) => {
      const rows = await supervisionsHeld({
        where: {
          projectId,
          contentRedactedAt: null,
          closedAt: { [Op.lt]: cutoff },
        },
        limit,
        transaction: erasing.transaction,
      });
      for (const row of rows) await eraseSupervision({ ...erasing, row });
      return rows.length > 0 ? from : undefined;
    },
  });
};

type Aged = {
  id: string;
  stream_id: string;
  /** As the database writes it, which a `Date` would cut short. */
  recorded_at: string;
  public_id: string;
  due: boolean;
};

const eraseDueObservations = (sweep: Sweep): Promise<void> => {
  const { projectId, cutoff, batchSize: limit } = sweep;
  return drain<Pick<Aged, 'recorded_at' | 'public_id'>>({
    sweep,
    from: { recorded_at: '-infinity', public_id: '' },
    erase: async ({ from: { recorded_at, public_id }, ...erasing }) => {
      const [found] = await db.sequelize.query(AGED_OBSERVATIONS, {
        replacements: { projectId, cutoff, limit, recorded_at, public_id },
        transaction: erasing.transaction,
      });
      const aged = found as Aged[];
      const streams = new Set<string>();
      const observations: string[] = [];
      for (const { id, stream_id, due } of aged) {
        if (!due) continue;
        streams.add(stream_id);
        observations.push(id);
      }
      if (observations.length > 0) {
        await eraseObservations({
          ...erasing,
          streams: { id: [...streams] },
          observations: { id: observations },
        });
      }
      return aged.at(-1);
    },
  });
};

/** In this order: a supervision erased reads no observation any more. */
export const sweepSupervisionContent = async (sweep: Sweep): Promise<void> => {
  await eraseDueRecords(sweep);
  await eraseDueSupervisions(sweep);
  await eraseDueObservations(sweep);
};
