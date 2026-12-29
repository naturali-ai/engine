import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { findActor } from './actorResolution';
import { SYSTEM_ROOT, type SystemModule } from './filePaths';
import { ownTraceRowIdsSql } from './traceActor';

const log = createDebug('naturali-engine:systemPathOwner');

/**
 * Whom a read of stored files and documents serves: every reader its policies
 * admit, or one actor (public id), whose own engine-written content is all it
 * reaches under `/.system/`.
 */
export type ContentReader = { actorId: string } | 'any';

/** One clause on a `File` row's `path`. */
export type PathCondition = Record<symbol, unknown>;

/** The reader of work or a request serving `actorId`, if it serves one. */
export const contentReader = (
  actorId: string | null | undefined
): ContentReader => {
  return actorId ? { actorId } : 'any';
};

/**
 * Whose each module's directories are: the query of the directory names (the
 * segment after the module) belonging to an actor's row, or `null` for a
 * module whose content is no actor's.
 */
const DIRECTORY_OWNERS: {
  [M in SystemModule]: ((actorDbId: number) => string) | null;
} = {
  // A contact's media, read by the channel's own turn and by no request.
  channels: null,
  conversations: (actorDbId) => {
    return `SELECT public_id FROM conversations WHERE actor_id = ${actorDbId}`;
  },
  playbooks: (actorDbId) => {
    return `SELECT public_id FROM playbook_cases WHERE actor_id = ${actorDbId}`;
  },
  traces: (actorDbId) => {
    return `SELECT public_id FROM traces WHERE id IN (${ownTraceRowIdsSql(actorDbId)})`;
  },
};

/** The `LIKE` pattern of each directory of an actor's, as one SQL array. */
const ownPatternsSql = (actorDbId: number): string => {
  const patterns = Object.entries(DIRECTORY_OWNERS).flatMap(
    ([module, directories]) => {
      if (!directories) return [];
      // `_` and `%` in a directory's name match themselves only.
      return [
        `SELECT '${SYSTEM_ROOT}/${module}/' ||
           regexp_replace(own.public_id, '([\\\\%_])', '\\\\\\1', 'g') || '/%'
           FROM (${directories(actorDbId)}) AS own`,
      ];
    }
  );
  return `ARRAY(${patterns.join(' UNION ALL ')})`;
};

const readerDbId = async (actorId: string): Promise<number | null> => {
  const actor = await findActor({
    where: { publicId: actorId },
    attributes: ['id'],
  });
  // Integer from the actor row, never caller text.
  return actor ? Number(actor.id) : null;
};

/**
 * The `File` conditions leaving `reader` its own part of the reserved root,
 * beside everything outside it; none for a reader that serves no actor.
 */
export const readerPathConditions = async (
  reader: ContentReader
): Promise<PathCondition[]> => {
  if (reader === 'any') return [];
  log('readerPathConditions: actorId=%s', reader.actorId);
  const actorDbId = await readerDbId(reader.actorId);
  return [
    {
      [Op.or]: [
        { path: null },
        { path: { [Op.notLike]: `${SYSTEM_ROOT}/%` } },
        ...(actorDbId === null
          ? []
          : [
              {
                path: {
                  [Op.like]: {
                    [Op.any]: db.sequelize.literal(ownPatternsSql(actorDbId)),
                  },
                },
              },
            ]),
      ],
    },
  ];
};

/** Whether `reader` reaches what is stored at `path`. */
export const readerReachesPath = async (args: {
  reader: ContentReader;
  path: string | null | undefined;
}): Promise<boolean> => {
  const { path, reader } = args;
  // A stored path is normalized, so its spelling says where it is filed.
  if (reader === 'any' || !path?.startsWith(`${SYSTEM_ROOT}/`)) return true;
  log('readerReachesPath: actorId=%s path=%s', reader.actorId, path);
  const actorDbId = await readerDbId(reader.actorId);
  if (actorDbId === null) return false;
  const [rows] = await db.sequelize.query(
    `SELECT 1 WHERE $path LIKE ANY (${ownPatternsSql(actorDbId)})`,
    { bind: { path } }
  );
  return rows.length > 0;
};
