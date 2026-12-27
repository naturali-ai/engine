import { db } from '../db';
import { tryShareForTransaction } from './advisoryLocks';
import type { Transaction } from './dbTransaction';

/**
 * What holds the actions of a project: its stops and its pause, each from its
 * commit. A decision reads them under the shared lock, and whoever stopped or
 * paused then takes the exclusive one, so none acts after it answers.
 *
 * A stop is read three ways, as each asks something else of it: whether one is
 * active, whether one came after an action, and when the last one ended.
 */

/**
 * Whether a row of `projects` is held by itself and not by a stop: its pause.
 * Such a hold leaves the actions as they were. Another is another `OR` here.
 */
const isHeld = (project: string) => {
  return `(${project}.paused_at IS NOT NULL)`;
};

/** What holds, if anything, and how many stops the project ever had. */
export type Hold = { stop: { id: string } | null; stops: number };

/** What holds, the stop before the pause, in the one view of a statement. */
export const activeStop = async (args: {
  projectId: number;
  transaction: Transaction;
}): Promise<Hold> => {
  const { projectId, transaction } = args;
  const [rows] = await db.sequelize.query(
    `SELECT (
              SELECT count(*)::integer FROM action_stops
               WHERE project_id = project.id
            ) AS stops, COALESCE((
              SELECT public_id FROM action_stops
               WHERE project_id = project.id AND released_at IS NULL
               ORDER BY id LIMIT 1
            ), CASE WHEN ${isHeld('project')} THEN public_id END) AS held_by
       FROM projects project WHERE id = :projectId`,
    { replacements: { projectId }, transaction }
  );
  const [{ stops, held_by: id }] = rows as [
    { stops: number; held_by: string | null },
  ];
  return { stop: id === null ? null : { id }, stops };
};

/**
 * What holds, read where whoever stops or pauses waits for the transaction to
 * end. False at once while one waits: who decides never does.
 */
export const readStop = async (args: {
  projectId: number;
  transaction: Transaction;
}): Promise<Hold | false> => {
  const { projectId, transaction } = args;
  const held = await tryShareForTransaction({
    sequelize: db.sequelize,
    transaction,
    namespace: 'actionStop',
    id: projectId,
  });
  if (!held) return false;
  return activeStop({ projectId, transaction });
};

/**
 * The project has no stop that the decision of the last action did not see.
 * Counted, so no clock says which came first.
 */
const IS_UNSTOPPED = `((
    SELECT count(*) FROM action_stops stop
     WHERE stop.project_id = "Supervision"."project_id"
  ) = (
    SELECT stops_seen FROM supervision_records
     WHERE supervision_id = "Supervision"."id"
       AND generation = "Supervision"."last_action_generation"))`;

/**
 * For a list of supervisions: what keeps the last action from being done, or
 * null. The stop is said before the pause: no resume ends it.
 */
export const HELD_BY = `(CASE
  WHEN ${IS_UNSTOPPED} IS NOT TRUE THEN 'stopped'
  WHEN EXISTS (
    SELECT FROM projects paused
     WHERE paused.id = "Supervision"."project_id"
       AND ${isHeld('paused')}) THEN 'paused' END)`;

/**
 * Each supervision that was held and that nothing holds, and since when.
 *
 * It goes project by project, and `OFFSET 0` keeps the planner to it: it counts
 * the held too late, and would try each of them against each project.
 */
export const RELEASED = `SELECT supervision.id,
         GREATEST(stop.last_release, supervision.last_evaluated_at)
    FROM (
      SELECT DISTINCT project_id FROM supervisions
       WHERE closed_at IS NULL AND held
    ) project JOIN projects
      ON projects.id = project.project_id AND NOT ${isHeld('projects')}
    CROSS JOIN LATERAL (
      SELECT max(released_at) AS last_release,
             bool_and(released_at IS NOT NULL) AS over
        FROM action_stops WHERE project_id = project.project_id
    ) stop CROSS JOIN LATERAL (
      SELECT id, last_evaluated_at FROM supervisions
       WHERE project_id = project.project_id AND closed_at IS NULL AND held
      OFFSET 0
    ) supervision
   WHERE stop.over IS NOT FALSE`;
