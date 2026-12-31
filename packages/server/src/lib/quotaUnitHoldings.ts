/**
 * What a subscriber holds of a unit that quotas of `window: current` cap, as
 * the app's own records state it: of one key, of none, or whatever the key. A
 * unit a time window counts is not restated, whose events stand.
 */
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type { CallSubject } from './callSubject';
import type { Transaction } from './dbTransaction';
import { idempotencyKeyReused } from './idempotencyClaim';
import { resolveNamedSubject } from './namedSubject';
import { windowedUnitError } from './quotaBreach';
import { heldByActor } from './quotaUnitCount';
import { assertNotWindowed, rearm } from './quotaUnitRelease';
import {
  assertUnitName,
  keyRequired,
  mapUnitBudget,
  unitBudgets,
  type UnitHolderRequest,
  unitQuotasOf,
  type UnitRead,
  writeProjectUnits,
} from './quotaUnits';
import { STOCK_QUOTA_WINDOW } from './quotaWindows';

const log = createDebug('naturali-engine:quotas');

/** The unreleased units the holdings state, as a `where` of the reports. */
type Held = Record<string, unknown> & { projectId: number; unit: string };

/** The units held of one key, or of none, by their idempotency keys. */
export type KeyHoldings = { key: string | null; idempotencyKeys: string[] };

export type StatedHoldings = {
  /** Whether `held` is every key the subscriber holds, not the one it names. */
  everyKey: boolean;
  held: KeyHoldings[];
};

type HoldingsRequest = Omit<UnitHolderRequest, 'key'> & StatedHoldings;

const MAX_HOLDINGS = 10_000;

/**
 * A group's units may each name a member, whose own quota of a time window
 * counts them too.
 */
const assertMembersNotWindowed = async (args: {
  releasing: Held;
  transaction: Transaction;
}): Promise<void> => {
  const { releasing, transaction } = args;
  const { projectId, unit } = releasing;
  const quotas = await db.Quota.findAll({
    where: {
      projectId,
      metric: 'units',
      unit,
      scope: 'actor',
      window: { [Op.ne]: STOCK_QUOTA_WINDOW },
    },
    transaction,
  });
  for (const quota of quotas) {
    const counted = await db.QuotaUnitReport.findOne({
      where: {
        ...releasing,
        actorPublicId: quota.scopeRef ?? { [Op.ne]: null },
      },
      attributes: ['id'],
      transaction,
    });
    if (counted) throw windowedUnitError(quota);
  }
};

/** Whose units the holdings are: a group's, or an actor's outside any. */
const holderOf = async (args: {
  subject: CallSubject;
  transaction: Transaction;
}) => {
  const { actor, actorGroupPublicId } = args.subject;
  if (actorGroupPublicId !== null) return { actorGroupPublicId };
  return {
    actorGroupPublicId: null,
    ...(actor
      ? await heldByActor({
          id: actor.publicId,
          transaction: args.transaction,
        })
      : { actorPublicId: null }),
  };
};

/** The key each idempotency key is stated of. */
const readHoldings = (args: HoldingsRequest): Map<string, string | null> => {
  assertUnitName(args.unit);
  const refuse = (message: string) => {
    return new DomainError('VALIDATION_FAILED', message);
  };
  if (args.actorId !== undefined && args.actorGroupId !== undefined) {
    throw refuse(
      "actor_id and actor_group_id name two holders: a group's holdings are of all its members."
    );
  }
  const keys = args.held.map(({ key }) => {
    return key;
  });
  if (new Set(keys).size < keys.length) {
    throw refuse('keys names one key twice.');
  }
  const units = args.held.flatMap(({ key, idempotencyKeys }) => {
    return idempotencyKeys.map((idempotencyKey) => {
      return { key, idempotencyKey };
    });
  });
  if (Math.max(units.length, keys.length) > MAX_HOLDINGS) {
    throw refuse(
      `Holdings state at most ${MAX_HOLDINGS} keys and ${MAX_HOLDINGS} idempotency keys.`
    );
  }
  const stated = new Map<string, string | null>();
  for (const { key, idempotencyKey } of units) {
    if (stated.has(idempotencyKey) && stated.get(idempotencyKey) !== key) {
      throw refuse(`keys states '${idempotencyKey}' of two keys.`);
    }
    stated.set(idempotencyKey, key);
  }
  return stated;
};

/** Refuses units of no key where a `per_key` quota counts them. */
const assertKeyless = async (read: UnitRead): Promise<void> => {
  const perKey = (await unitQuotasOf(read)).some((quota) => {
    return quota.perKey;
  });
  if (perKey) throw keyRequired({ unit: read.unit });
};

/** The stated idempotency keys already held of the key they are stated of. */
const keptKeys = async (args: {
  held: Held;
  stated: Map<string, string | null>;
  transaction: Transaction;
}): Promise<Set<string>> => {
  const { held, stated, transaction } = args;
  const rows = await db.QuotaUnitReport.findAll({
    where: { ...held, idempotencyKey: [...stated.keys()] },
    attributes: ['idempotencyKey', 'key'],
    transaction,
  });
  return new Set(
    rows.flatMap(({ idempotencyKey, key }) => {
      return stated.get(idempotencyKey) === key ? [idempotencyKey] : [];
    })
  );
};

/**
 * Refuses an idempotency key still held once the holdings are released: of
 * another unit, by someone else, or of a key the request does not state.
 */
const assertUnheld = async (args: {
  projectId: number;
  idempotencyKeys: string[];
  transaction: Transaction;
}): Promise<void> => {
  const { projectId, idempotencyKeys, transaction } = args;
  const taken = await db.QuotaUnitReport.findOne({
    where: { projectId, releasedAt: null, idempotencyKey: idempotencyKeys },
    attributes: ['idempotencyKey'],
    transaction,
  });
  if (!taken) return;
  throw idempotencyKeyReused({
    idempotencyKey: taken.idempotencyKey,
    claimedBy: 'unit report',
  });
};

/** Counts what is missing, one unit each: no limit refuses what exists. */
const addUnits = async (args: {
  holder: {
    projectId: number;
    unit: string;
    actorPublicId: string | null;
    actorGroupPublicId: string | null;
  };
  missing: [idempotencyKey: string, key: string | null][];
  now: Date;
  transaction: Transaction;
}): Promise<void> => {
  const { holder, missing, now, transaction } = args;
  await assertUnheld({
    projectId: holder.projectId,
    idempotencyKeys: missing.map(([idempotencyKey]) => {
      return idempotencyKey;
    }),
    transaction,
  });
  await db.QuotaUnitReport.bulkCreate(
    missing.map(([idempotencyKey, key]) => {
      return { ...holder, key, idempotencyKey, quantity: 1, createdAt: now };
    }),
    { transaction }
  );
};

/** The keys, of those named, among the units a `where` selects. */
const keysAmong = async (args: {
  where: Held;
  transaction: Transaction;
}): Promise<string[]> => {
  const rows = await db.QuotaUnitReport.findAll({
    ...args,
    attributes: ['key'],
    group: ['key'],
  });
  return rows.flatMap(({ key }) => {
    return key === null ? [] : [key];
  });
};

/**
 * Makes what is stated all the subscriber holds of the unit, or of the one key
 * it states: what is missing is added whatever the limit, since it exists, and
 * what is absent is released. Stating every key, a unit held of another key is
 * released there and added to the one stated.
 */
export const setUnitHoldings = async (args: HoldingsRequest) => {
  const { projectId, unit, everyKey } = args;
  log('setUnitHoldings: project=%d unit=%s', projectId, unit);
  const stated = readHoldings(args);
  const key = everyKey ? null : (args.held[0]?.key ?? null);
  const subject = await resolveNamedSubject(args);
  const { actorGroupPublicId } = subject;
  const actorPublicId = subject.actor?.publicId ?? null;

  return writeProjectUnits({
    projectId,
    write: async ({ transaction, now }) => {
      const read = { subject, unit, now, transaction };
      await assertNotWindowed({ ...read, actorGroupPublicId });
      if (!everyKey && key === null) await assertKeyless(read);
      const held = {
        projectId,
        unit,
        releasedAt: null,
        ...(everyKey ? {} : { key }),
        ...(await holderOf({ subject, transaction })),
      };

      const kept = await keptKeys({ held, stated, transaction });
      const releasing = {
        ...held,
        ...(kept.size > 0 ? { idempotencyKey: { [Op.notIn]: [...kept] } } : {}),
      };
      if (actorGroupPublicId !== null) {
        await assertMembersNotWindowed({ releasing, transaction });
      }
      const keys = await keysAmong({ where: releasing, transaction });
      const [released] = await db.QuotaUnitReport.update(
        { releasedAt: now },
        { where: releasing, transaction }
      );

      const missing = [...stated].filter(([idempotencyKey]) => {
        return !kept.has(idempotencyKey);
      });
      const holder = { projectId, unit, actorPublicId, actorGroupPublicId };
      await addUnits({ holder, missing, now, transaction });

      const used = await db.QuotaUnitReport.sum('quantity', {
        where: held,
        transaction,
      });
      if (released > 0) await rearm({ ...read, keys });
      const budgets = await unitBudgets({ ...read, key });
      return {
        project_id: args.projectPublicId,
        unit,
        actor_id: actorPublicId,
        actor_group_id: actorGroupPublicId,
        key,
        added: missing.length,
        released,
        used: Number(used ?? 0),
        quotas: budgets.map((budget) => {
          return mapUnitBudget({ budget, now });
        }),
      };
    },
  });
};
