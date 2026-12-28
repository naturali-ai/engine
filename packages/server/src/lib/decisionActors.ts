import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { findActor } from './actorResolution';

const log = createDebug('naturali-engine:decisions');

/** The case or session holding a decision's work, when its source has one. */
const holderOf = (row: {
  sourceType: string | null;
  sourceId: string | null;
  sourceSessionId: string | null;
}) => {
  if (row.sourceType === 'playbook_case' && row.sourceId) {
    return db.PlaybookCase.findOne({
      where: { publicId: row.sourceId },
      attributes: ['actorId'],
    });
  }
  if (row.sourceType === 'generation' && row.sourceSessionId) {
    return db.Session.findOne({
      where: { publicId: row.sourceSessionId },
      attributes: ['actorId'],
    });
  }
  return null;
};

/**
 * The actor whose work a decision holds: a `playbook_case` source's case
 * actor, a `generation` source's session actor. Any other decision, one
 * opened through the API included, is no actor's.
 */
export const findDecisionActorId = async (args: {
  id: string;
}): Promise<string | null> => {
  const row = await db.Decision.findOne({
    where: { publicId: args.id },
    attributes: ['sourceType', 'sourceId', 'sourceSessionId'],
  });
  const holder = row ? await holderOf(row) : null;
  if (!holder?.actorId) return null;
  const actor = await db.Actor.findByPk(holder.actorId, {
    attributes: ['publicId'],
  });
  log('findDecisionActorId: id=%s actor=%s', args.id, actor?.publicId);
  return actor?.publicId ?? null;
};

/** A listing's `where` for the decisions whose work belongs to one actor. */
export type ActorDecisionsWhere = { [Op.or]: Record<string, unknown>[] };

/** The decisions whose work belongs to `actorId`, as a listing's `where`. */
export const actorDecisionsWhere = async (args: {
  actorId: string;
}): Promise<ActorDecisionsWhere> => {
  const actor = await findActor({
    where: { publicId: args.actorId },
    attributes: ['id'],
  });
  const owned = { actorId: actor?.id ?? null };
  const [cases, sessions] = await Promise.all([
    db.PlaybookCase.findAll({ where: owned, attributes: ['publicId'] }),
    db.Session.findAll({ where: owned, attributes: ['publicId'] }),
  ]);
  return {
    [Op.or]: [
      {
        sourceType: 'playbook_case',
        sourceId: cases.map((row) => {
          return row.publicId;
        }),
      },
      {
        sourceType: 'generation',
        sourceSessionId: sessions.map((row) => {
          return row.publicId;
        }),
      },
    ],
  };
};
