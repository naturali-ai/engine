import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import type { RecordedPrincipal } from './principals';
import { isUnderLegalHold, lockActions, type ProjectRef } from './projectHold';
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

/**
 * An observation no decision within the window read, nor any will: its observer
 * read the same again before the window, or no supervision is left that asks for
 * it: each has a watch on every subject it reads. A withdrawal goes with what it
 * withdrew.
 */
const DUE_OBSERVATIONS = `
  SELECT it.id, it.stream_id, it.recorded_at, it.public_id
    FROM observations it
    JOIN observation_streams stream ON stream.id = it.stream_id
    JOIN observations reading
      ON reading.id = COALESCE(it.withdraws_id, it.id)
   WHERE it.project_id = :projectId AND it.content_redacted_at IS NULL
     AND it.recorded_at < :cutoff
     AND (it.recorded_at, it.public_id) > (:recorded_at, :public_id)
     AND (reading.content_redacted_at IS NOT NULL
       OR EXISTS (
         SELECT FROM observations later
          WHERE later.stream_id = reading.stream_id
            AND later.stream_seq > reading.stream_seq
            AND later.withdraws_id IS NULL AND later.recorded_at < :cutoff
            AND later.revision IS NOT DISTINCT FROM reading.revision
            AND later.observer_type = reading.observer_type
            AND later.observer_id = reading.observer_id
            AND later.observer_kind = reading.observer_kind)
       OR NOT EXISTS (
         SELECT FROM supervision_watches watch
          WHERE watch.project_id = stream.project_id
            AND watch.subject = stream.subject AND watch.name = stream.name))
   ORDER BY it.recorded_at, it.public_id LIMIT :limit`;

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

type Due = {
  id: string;
  stream_id: string;
  recorded_at: Date;
  public_id: string;
};

const eraseDueObservations = (sweep: Sweep): Promise<void> => {
  const { projectId, cutoff, batchSize: limit } = sweep;
  return drain<Pick<Due, 'recorded_at' | 'public_id'>>({
    sweep,
    from: { recorded_at: new Date(0), public_id: '' },
    erase: async ({ from, ...erasing }) => {
      const { recorded_at, public_id } = from;
      // Nobody decides by a reading that is being erased.
      await lockActions({ projectId, transaction: erasing.transaction });
      const [found] = await db.sequelize.query(DUE_OBSERVATIONS, {
        replacements: { projectId, cutoff, limit, recorded_at, public_id },
        transaction: erasing.transaction,
      });
      const due = found as Due[];
      const idsOf = (key: 'id' | 'stream_id') => {
        return due.map((row) => {
          return row[key];
        });
      };
      if (due.length === 0) return undefined;
      await eraseObservations({
        ...erasing,
        streams: { id: idsOf('stream_id') },
        observations: { id: idsOf('id') },
      });
      return due.at(-1);
    },
  });
};

/** In this order: a supervision erased reads no observation any more. */
export const sweepSupervisionContent = async (sweep: Sweep): Promise<void> => {
  await eraseDueRecords(sweep);
  await eraseDueSupervisions(sweep);
  await eraseDueObservations(sweep);
};
