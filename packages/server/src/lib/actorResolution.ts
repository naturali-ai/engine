import createDebug from 'debug';

import { db } from '../db';
import type { Transaction } from './dbTransaction';

/**
 * Every lookup of an actor by its public id
 * (`tests/harness/actorResolution.test.mjs`). An actor joined into another
 * (`lib/actorUnion.ts`) stays as a signpost, and its id, wherever it is still
 * held, names the actor it leads to. None is stored leading to another, but
 * what is read in two steps may meet a union committed between them, so it is
 * followed until it arrives.
 */

const log = createDebug('naturali-engine:actorResolution');

type Actor = InstanceType<(typeof db)['Actor']>;
type FindOptions = NonNullable<Parameters<(typeof db)['Actor']['findOne']>[0]>;

/** The options, reading also where the row leads. */
const withPointer = (options: FindOptions): FindOptions => {
  return Array.isArray(options.attributes)
    ? {
        ...options,
        attributes: [...new Set([...options.attributes, 'id', 'mergedIntoId'])],
      }
    : options;
};

/**
 * `db.Actor.findOne`, answering the actor a signpost leads to. The `where`
 * selects by the id as it was given; a signpost and its actor share a project,
 * so a project it names still holds.
 */
export const findActor = async (
  options: FindOptions
): Promise<Actor | null> => {
  const reading = withPointer(options);
  let row = await db.Actor.findOne(reading);
  while (row?.mergedIntoId) {
    log('findActor: row %d leads to %d', row.id, row.mergedIntoId);
    const where = { id: row.mergedIntoId };
    row = await db.Actor.findOne({ ...reading, where });
  }
  return row;
};

/**
 * The row an id names itself, a signpost included: for the union and for what
 * deletes one actor, which must never reach the actor a signpost leads to.
 */
export const findActorAsNamed = (args: {
  id: string;
  transaction?: Transaction;
}): Promise<Actor | null> => {
  return db.Actor.findOne({
    where: { publicId: args.id },
    transaction: args.transaction,
  });
};

/** An actor read through a foreign key, or the one it leads to. */
export const followActor = async (
  actor: Actor | null
): Promise<Actor | null> => {
  let row = actor;
  while (row?.mergedIntoId) row = await db.Actor.findByPk(row.mergedIntoId);
  return row;
};

/** Where each id that names a signpost leads; an id absent names itself. */
export const signpostsAmong = async (
  ids: Iterable<string>
): Promise<Map<string, { id: string; externalId: string | null }>> => {
  const named = [...new Set(ids)];
  if (named.length === 0) return new Map();
  const rows = await db.Actor.findAll({
    where: { publicId: named },
    attributes: ['publicId'],
    include: [
      {
        model: db.Actor,
        as: 'mergedInto',
        attributes: ['publicId', 'externalId'],
        required: true,
      },
    ],
  });
  return new Map(
    rows.flatMap(({ publicId, mergedInto }) => {
      return mergedInto
        ? [
            [
              publicId,
              {
                id: mergedInto.publicId,
                externalId: mergedInto.externalId ?? null,
              },
            ] as const,
          ]
        : [];
    })
  );
};

/** Every id that names the actor `id` is of: its own, and those joined into it. */
export const idsLeadingTo = async (args: {
  id: string;
  transaction?: Transaction;
}): Promise<string[]> => {
  const joined = await db.Actor.findAll({
    attributes: ['publicId'],
    include: [
      {
        model: db.Actor,
        as: 'mergedInto',
        attributes: [],
        where: { publicId: args.id },
        required: true,
      },
    ],
    transaction: args.transaction,
  });
  return [
    args.id,
    ...joined.map(({ publicId }) => {
      return publicId;
    }),
  ];
};

/** The id of the actor `id` names: its own, or where its signpost leads. */
export const currentActorId = async (id: string): Promise<string> => {
  return (await signpostsAmong([id])).get(id)?.id ?? id;
};
