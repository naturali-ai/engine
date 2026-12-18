/**
 * The `triggers` quota: how many trigger records a project, or every project
 * of an organization together, may hold. `createTrigger` (`lib/triggers.ts`)
 * inserts every trigger through `insertWithinTriggerQuotas`, so REST,
 * formations and `builtin` tools all cross it
 * (`tests/harness/triggerQuotaChokepoint.test.mjs`).
 */
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { lockForTransaction } from './advisoryLocks';
import type { Transaction } from './dbTransaction';
import { type CountQuotaBreach, quotaBreachError } from './quotaBreach';

const log = createDebug('naturali-engine:quotas');

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

export const TRIGGERS_METRIC = 'triggers';

/**
 * The quota's count: its project's triggers, or those of every project of its
 * organization, archived ones included. A deleted project's triggers are
 * deleted with it, so they stop counting.
 */
export const usedTriggers = async (args: {
  quota: QuotaInstance;
  transaction?: Transaction;
}): Promise<number> => {
  if (args.quota.organizationId === null) {
    return db.Trigger.count({
      where: { projectId: args.quota.projectId },
      transaction: args.transaction,
    });
  }
  return db.Trigger.count({
    include: [
      {
        model: db.Project,
        as: 'project',
        attributes: [],
        where: { organizationId: args.quota.organizationId },
        required: true,
      },
    ],
    transaction: args.transaction,
  });
};

const evaluateTriggerQuota = async (args: {
  quota: QuotaInstance;
  transaction: Transaction;
}): Promise<CountQuotaBreach | null> => {
  const { quota } = args;
  const used = await usedTriggers(args);
  const limit = Number(quota.limit);
  log(
    'evaluateTriggerQuota: quota=%s used=%d limit=%d',
    quota.publicId,
    used,
    limit
  );
  if (used < limit) return null;
  return {
    quotaId: quota.publicId,
    scope: quota.scope,
    scopeRef: quota.scopeRef,
    metric: quota.metric,
    window: quota.window,
    limit,
    reason: 'count_exceeded',
    used,
  };
};

const triggerQuotasOf = async (args: {
  projectId: number;
}): Promise<QuotaInstance[]> => {
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['organizationId'],
  });
  const organizationId = project?.organizationId ?? null;
  const owners: Array<Record<string, number>> = [{ projectId: args.projectId }];
  if (organizationId !== null) owners.push({ organizationId });
  return (await db.Quota.findAll({
    where: { metric: TRIGGERS_METRIC, [Op.or]: owners },
  })) as QuotaInstance[];
};

/**
 * Serializes the count per quota owner: the organization's lock first, then
 * the project's, so two creates contending for both never deadlock.
 */
const lockQuotaOwners = async (args: {
  quotas: QuotaInstance[];
  transaction: Transaction;
}): Promise<void> => {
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
      namespace: 'organizationTriggerCount',
      id: organizationId,
    });
  }
  if (projectId != null) {
    await lockForTransaction({
      sequelize: db.sequelize,
      transaction: args.transaction,
      namespace: 'projectTriggerCount',
      id: projectId,
    });
  }
};

/**
 * Runs `insert` unless a `triggers` quota of the project or its organization
 * is full. The count and the insert share one transaction holding the quota
 * owners' locks, so two creates never both take the last slot. The project's
 * breach is answered before its organization's.
 */
export const insertWithinTriggerQuotas = async <T>(args: {
  projectId: number;
  insert: (transaction: Transaction | undefined) => Promise<T>;
}): Promise<T> => {
  const quotas = await triggerQuotasOf(args);
  if (quotas.length === 0) return args.insert(undefined);
  log(
    'insertWithinTriggerQuotas: project=%d quotas=%d',
    args.projectId,
    quotas.length
  );
  const ordered = [...quotas].sort((a, b) => {
    return (
      Number(a.scope === 'organization') - Number(b.scope === 'organization')
    );
  });
  return db.sequelize.transaction(async (transaction) => {
    await lockQuotaOwners({ quotas, transaction });
    for (const quota of ordered) {
      const breach = await evaluateTriggerQuota({ quota, transaction });
      if (breach) throw quotaBreachError(breach);
    }
    return args.insert(transaction);
  });
};
