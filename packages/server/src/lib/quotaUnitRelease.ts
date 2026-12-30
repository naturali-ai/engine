/**
 * Units given back: by the idempotency key they were reported with, or all of
 * a `key` at once. A unit a time window counts is not, whose events stand.
 */
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { type CallSubject, resolveEndUserSubject } from './callSubject';
import type { Transaction } from './dbTransaction';
import { windowedUnitError } from './quotaBreach';
import { clearQuotaFired } from './quotaEvents';
import { namedByScope } from './quotaScopeMatch';
import { countsOutsideGroups } from './quotaTerms';
import { countsHeldUnits, keysWithinLimit, usedUnits } from './quotaUnitCount';
import { assertUnitName, unitQuotasOf, writeProjectUnits } from './quotaUnits';

const log = createDebug('naturali-engine:quotas');

type ReportInstance = InstanceType<(typeof db)['QuotaUnitReport']>;

type HeldRead = {
  subject: CallSubject;
  unit: string;
  now: Date;
  transaction: Transaction;
};

/** Refuses when a time window counts the unit for whoever holds it. */
export const assertNotWindowed = async (
  args: HeldRead & {
    /** The group the units are of; an actor's plan counts none of those. */
    actorGroupPublicId: string | null;
  }
): Promise<void> => {
  const windowed = (await unitQuotasOf(args)).find((quota) => {
    if (countsHeldUnits(quota)) return false;
    return !(countsOutsideGroups(quota) && args.actorGroupPublicId !== null);
  });
  if (windowed) throw windowedUnitError(windowed);
};

/**
 * A quota back within its limit announces its next breach: a `per_key` one for
 * each of `keys` that is.
 */
export const rearm = async (
  args: HeldRead & { keys: string[] }
): Promise<void> => {
  const { subject, now, transaction } = args;
  for (const quota of await unitQuotasOf(args)) {
    const heldBy = namedByScope({ scope: quota.scope, subject });
    const count = { quota, heldBy, now, transaction };
    if (quota.perKey) {
      const keys = await keysWithinLimit({ ...count, keys: args.keys });
      if (keys.length > 0) await clearQuotaFired({ quota, keys, transaction });
    } else if ((await usedUnits(count)) <= Number(quota.limit)) {
      await clearQuotaFired({ quota, keys: [], transaction });
    }
  }
};

/** The unreleased units a release names, as a `where` of the reports. */
type Released =
  | { projectId: number; idempotencyKey: string; releasedAt: null }
  | { projectId: number; unit: string; key: string; releasedAt: null };

type Holder = Pick<
  ReportInstance,
  'unit' | 'key' | 'actorPublicId' | 'actorGroupPublicId'
>;

const holdersOf = (args: {
  released: Released;
  transaction?: Transaction;
}): Promise<Holder[]> => {
  const columns = ['unit', 'key', 'actorPublicId', 'actorGroupPublicId'];
  return db.QuotaUnitReport.findAll({
    where: args.released,
    attributes: columns,
    group: columns,
    transaction: args.transaction,
  });
};

const holderId = (holder: Holder): string => {
  return JSON.stringify([holder.actorPublicId, holder.actorGroupPublicId]);
};

const releaseHeld = async (args: {
  projectId: number;
  released: Released;
}): Promise<ReportInstance[]> => {
  const { projectId, released } = args;
  const subjects = new Map<string, CallSubject>();
  for (;;) {
    const named = await holdersOf({ released });
    if (named.length === 0) return [];
    // Before the lock, whose holder must need no second connection.
    for (const holder of named) {
      if (subjects.has(holderId(holder))) continue;
      const { subject } = await resolveEndUserSubject({
        projectId,
        agent: null,
        endUser: {
          actorId: holder.actorPublicId,
          actorGroupId: holder.actorGroupPublicId,
        },
      });
      subjects.set(holderId(holder), subject);
    }
    const reports = await writeProjectUnits({
      projectId,
      write: async ({ transaction, now }) => {
        const reads = [];
        for (const holder of await holdersOf({ released, transaction })) {
          const subject = subjects.get(holderId(holder));
          // Someone whose units were reported since: resolved, then retried.
          if (!subject) return null;
          const { unit, key, actorGroupPublicId } = holder;
          const read = { subject, unit, now, transaction };
          await assertNotWindowed({ ...read, actorGroupPublicId });
          reads.push({ ...read, keys: key === null ? [] : [key] });
        }
        const [, rows] = await db.QuotaUnitReport.update(
          { releasedAt: now },
          { where: released, transaction, returning: true }
        );
        for (const read of reads) await rearm(read);
        return rows;
      },
    });
    if (reports) return reports;
  }
};

/** What a request releases: one report's units, or every unit of a key. */
const readRelease = (args: {
  projectId: number;
  unit: string | undefined;
  key: string | undefined;
  idempotencyKey: string | undefined;
}): Released => {
  const { projectId, unit, key, idempotencyKey } = args;
  if (key === undefined && unit === undefined) {
    if (idempotencyKey !== undefined) {
      return { projectId, idempotencyKey, releasedAt: null };
    }
    throw new DomainError(
      'VALIDATION_FAILED',
      'idempotency_key, or unit and key, is required: it names what to release.'
    );
  }
  if (idempotencyKey !== undefined) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'idempotency_key names one report, and unit and key every unit of a key: send one or the other.'
    );
  }
  if (key === undefined || unit === undefined) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'unit and key go together: they name every unit of a key.'
    );
  }
  assertUnitName(unit);
  return { projectId, unit, key, releasedAt: null };
};

/** Whose the units of one report were; a key's may be of several. */
const mapReport = (report: ReportInstance | undefined) => {
  return {
    key: report?.key ?? null,
    actor_id: report?.actorPublicId ?? null,
    actor_group_id: report?.actorGroupPublicId ?? null,
  };
};

/** What every report released together shares, and their total. */
const mapReleased = (reports: ReportInstance[]) => {
  const report = reports.at(0);
  return {
    released: report !== undefined,
    unit: report?.unit ?? null,
    quantity: reports.reduce((sum, { quantity }) => {
      return sum + quantity;
    }, 0),
    released_at: report?.releasedAt ?? null,
  };
};

/**
 * Gives back the units reported with an idempotency key, which may then be
 * reported again, or every unit of `key`, whoever holds them. What holds
 * nothing, unknown or already released, changes nothing.
 */
export const releaseUnits = async (args: {
  projectId: number;
  projectPublicId: string;
  unit: string | undefined;
  key: string | undefined;
  idempotencyKey: string | undefined;
}) => {
  const { projectId, key, idempotencyKey } = args;
  log('releaseUnits: project=%d', projectId);
  const reports = await releaseHeld({ projectId, released: readRelease(args) });
  return {
    project_id: args.projectPublicId,
    idempotency_key: idempotencyKey ?? null,
    ...(key === undefined
      ? mapReport(reports[0])
      : { ...mapReport(undefined), key }),
    ...mapReleased(reports),
  };
};
