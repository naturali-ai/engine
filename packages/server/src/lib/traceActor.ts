import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { findActor } from './actorResolution';

const log = createDebug('naturali-engine:traces');

/**
 * Whose traces a call reaches: every one its project scope holds, or only
 * those of the actor (public id) its request serves.
 */
export type TraceOwner = { actorId: string } | 'any';

/** A trace's `where`, beside its project scope; `id` is a subquery, never a list. */
export type OwnedTracesWhere = { id?: object };

/**
 * The row ids of an actor's own traces: every generation on them is the
 * actor's. A caller may group a turn under any `trace_id`, so holding one of
 * the actor's generations does not make a trace the actor's. `actorDbId` is an
 * integer from the actor row, never caller text.
 */
export const ownTraceRowIdsSql = (actorDbId: number): string => {
  return `SELECT g.trace_id FROM generations g
           WHERE g.started_by_actor_id = ${actorDbId}
             AND NOT EXISTS (
               SELECT 1 FROM generations o
                WHERE o.trace_id = g.trace_id
                  AND o.started_by_actor_id IS DISTINCT FROM ${actorDbId})`;
};

/** The `where` narrowing traces to `owner`'s ({@link ownTraceRowIdsSql}). */
export const ownedTracesWhere = async (
  owner: TraceOwner
): Promise<OwnedTracesWhere> => {
  if (owner === 'any') return {};
  log('ownedTracesWhere: actorId=%s', owner.actorId);
  const actor = await findActor({
    where: { publicId: owner.actorId },
    attributes: ['id'],
  });
  if (!actor) return { id: { [Op.in]: [] } };
  return {
    id: {
      [Op.in]: db.sequelize.literal(`(${ownTraceRowIdsSql(Number(actor.id))})`),
    },
  };
};

/** Whether a trace is one of `actorId`'s own. */
export const isActorsTrace = async (args: {
  id: string;
  actorId: string;
}): Promise<boolean> => {
  const owned = await ownedTracesWhere({ actorId: args.actorId });
  const row = await db.Trace.findOne({
    where: { [Op.and]: [{ publicId: args.id }, owned] },
    attributes: ['id'],
  });
  return row !== null;
};
