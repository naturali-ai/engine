/**
 * The quotas that count records: how many triggers, or active channels, a
 * project, or every project of an organization together, may hold. Every write
 * that adds one runs through `writeWithinRecordQuotas`, so REST, formations and
 * `builtin` tools all cross it
 * (`tests/harness/recordQuotaChokepoint.test.mjs`).
 */
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import {
  type AdvisoryLockNamespace,
  lockForTransaction,
} from './advisoryLocks';
import type { CallSubject } from './callSubject';
import type { Transaction } from './dbTransaction';
import { type CountQuotaBreach, quotaBreachError } from './quotaBreach';
import type { RecordCountMetric } from './quotaShape';

const log = createDebug('naturali-engine:quotas');

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

type Owner = { projectId: number } | { organizationId: number };

/** The records of one project, or of an organization's projects. */
const recordsOf = (owner: Owner) => {
  if ('projectId' in owner) return { where: { projectId: owner.projectId } };
  return {
    where: {},
    include: [
      {
        model: db.Project,
        as: 'project',
        attributes: [],
        where: { organizationId: owner.organizationId },
        required: true,
      },
    ],
  };
};

type RecordCount = {
  count: (args: { owner: Owner; transaction?: Transaction }) => Promise<number>;
  projectLock: AdvisoryLockNamespace;
  organizationLock: AdvisoryLockNamespace;
};

const RECORD_COUNTS: Record<RecordCountMetric, RecordCount> = {
  triggers: {
    count: ({ owner, transaction }) => {
      return db.Trigger.count({ ...recordsOf(owner), transaction });
    },
    projectLock: 'projectTriggerCount',
    organizationLock: 'organizationTriggerCount',
  },
  channels: {
    count: ({ owner, transaction }) => {
      const { where, ...records } = recordsOf(owner);
      return db.Channel.count({
        ...records,
        where: { ...where, active: true },
        transaction,
      });
    },
    projectLock: 'projectChannelCount',
    organizationLock: 'organizationChannelCount',
  },
};

/**
 * The quota's count: its project's records, or those of every project of its
 * organization, archived ones included. A deleted project's records are
 * deleted with it, so they stop counting.
 */
export const usedRecords = (args: {
  metric: RecordCountMetric;
  quota: QuotaInstance;
  transaction?: Transaction;
}): Promise<number> => {
  const { projectId, organizationId } = args.quota;
  return RECORD_COUNTS[args.metric].count({
    owner:
      organizationId === null
        ? { projectId: projectId as number }
        : { organizationId },
    transaction: args.transaction,
  });
};

const evaluateRecordQuota = async (args: {
  metric: RecordCountMetric;
  quota: QuotaInstance;
  transaction: Transaction;
}): Promise<CountQuotaBreach | null> => {
  const { metric, quota } = args;
  const used = await usedRecords(args);
  const limit = Number(quota.limit);
  log(
    'evaluateRecordQuota: quota=%s metric=%s used=%d limit=%d',
    quota.publicId,
    metric,
    used,
    limit
  );
  if (used < limit) return null;
  return {
    quotaId: quota.publicId,
    scope: quota.scope,
    scopeRef: quota.scopeRef,
    metric,
    window: quota.window,
    limit,
    reason: 'count_exceeded',
    used,
  };
};

const recordQuotasOf = async (args: {
  metric: RecordCountMetric;
  projectId: number;
}): Promise<QuotaInstance[]> => {
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['organizationId'],
  });
  const organizationId = project?.organizationId ?? null;
  const owners: Array<Record<string, number>> = [{ projectId: args.projectId }];
  if (organizationId !== null) owners.push({ organizationId });
  return (await db.Quota.findAll({
    where: { metric: args.metric, [Op.or]: owners },
  })) as QuotaInstance[];
};

/**
 * Serializes the count per quota owner: the organization's lock first, then
 * the project's, so two writes contending for both never deadlock.
 */
const lockQuotaOwners = async (args: {
  metric: RecordCountMetric;
  quotas: QuotaInstance[];
  transaction: Transaction;
}): Promise<void> => {
  const { projectLock, organizationLock } = RECORD_COUNTS[args.metric];
  const organizationId = args.quotas.find((quota) => {
    return quota.organizationId !== null;
  })?.organizationId;
  const projectId = args.quotas.find((quota) => {
    return quota.projectId !== null;
  })?.projectId;
  if (organizationId != null) {
    await lockForTransaction({
      sequelize: db.sequelize,
      transaction: args.transaction,
      namespace: organizationLock,
      id: organizationId,
    });
  }
  if (projectId != null) {
    await lockForTransaction({
      sequelize: db.sequelize,
      transaction: args.transaction,
      namespace: projectLock,
      id: projectId,
    });
  }
};

/**
 * Runs `write` unless it adds a record to a full quota of the project or its
 * organization. The count and the write share one transaction holding the
 * quota owners' locks, so two writes never both take the last slot. The
 * project's breach is answered before its organization's.
 *
 * `write` and `adds` reach the database through `transaction` alone: the
 * writes waiting for the lock may hold every other connection of the pool.
 */
export const writeWithinRecordQuotas = async <T>(args: {
  metric: RecordCountMetric;
  subject: CallSubject;
  /** Whether the write adds a record to the count, asked under the lock. */
  adds: (transaction: Transaction) => Promise<boolean>;
  write: (transaction: Transaction | undefined) => Promise<T>;
}): Promise<T> => {
  const { metric } = args;
  const { projectId } = args.subject;
  const quotas = await recordQuotasOf({ metric, projectId });
  if (quotas.length === 0) return args.write(undefined);
  log(
    'writeWithinRecordQuotas: metric=%s project=%d quotas=%d',
    metric,
    projectId,
    quotas.length
  );
  const ordered = [...quotas].sort((a, b) => {
    return (
      Number(a.scope === 'organization') - Number(b.scope === 'organization')
    );
  });
  return db.sequelize.transaction(async (transaction) => {
    await lockQuotaOwners({ metric, quotas, transaction });
    if (await args.adds(transaction)) {
      for (const quota of ordered) {
        const breach = await evaluateRecordQuota({
          metric,
          quota,
          transaction,
        });
        if (breach) throw quotaBreachError(breach);
      }
    }
    return args.write(transaction);
  });
};
