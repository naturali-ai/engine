/**
 * The `triggers` count cap: how many trigger records a project, or every
 * project of an organization together, may hold. `createTrigger` creates every
 * trigger through `createWithinTriggerQuota`, so REST, formations and a
 * `builtin` tool all cross it (`tests/harness/triggerQuotaChokepoint.test.mjs`).
 */
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { lockForTransaction } from './advisoryLocks';
import type { Transaction } from './dbTransaction';
import { projectScopeWhere } from './projectScope';
import { quotaBreachError } from './quotaBreach';

const log = createDebug('naturali-engine:quotas');

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

export const TRIGGERS_METRIC = 'triggers';

const quotaProjectIds = async (args: {
  quota: QuotaInstance;
  transaction?: Transaction;
}): Promise<number[]> => {
  const { quota } = args;
  if (quota.organizationId === null) {
    return quota.projectId === null ? [] : [quota.projectId];
  }
  const projects = await db.Project.findAll({
    where: { organizationId: quota.organizationId },
    attributes: ['id'],
    transaction: args.transaction,
  });
  return projects.map((project) => {
    return project.id as number;
  });
};

/** The triggers a quota counts: its project's, or its organization's projects'. */
export const usedTriggers = async (args: {
  quota: QuotaInstance;
  transaction?: Transaction;
}): Promise<number> => {
  const projectIds = await quotaProjectIds(args);
  if (projectIds.length === 0) return 0;
  return db.Trigger.count({
    where: projectScopeWhere({ projectIds }),
    transaction: args.transaction,
  });
};

const ownersOf = async (args: {
  projectId: number;
  transaction?: Transaction;
}): Promise<{ organizationId: number | null }> => {
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['organizationId'],
    transaction: args.transaction,
  });
  return { organizationId: project?.organizationId ?? null };
};

const triggerQuotas = (args: {
  projectId: number;
  organizationId: number | null;
  transaction?: Transaction;
}): Promise<QuotaInstance[]> => {
  const owners: Array<Record<string, number>> = [{ projectId: args.projectId }];
  if (args.organizationId !== null) {
    owners.push({ organizationId: args.organizationId });
  }
  return db.Quota.findAll({
    where: { metric: TRIGGERS_METRIC, [Op.or]: owners },
    transaction: args.transaction,
  }) as Promise<QuotaInstance[]>;
};

/** Refuses when a quota already counts `limit` triggers; the project's first. */
const assertBelowLimits = async (args: {
  quotas: QuotaInstance[];
  transaction: Transaction;
}): Promise<void> => {
  const ordered = [...args.quotas].sort((a, b) => {
    return (
      Number(a.scope === 'organization') - Number(b.scope === 'organization')
    );
  });
  for (const quota of ordered) {
    const used = await usedTriggers({ quota, transaction: args.transaction });
    const limit = Number(quota.limit);
    log(
      'assertBelowLimits: quota=%s used=%d limit=%d',
      quota.publicId,
      used,
      limit
    );
    if (used < limit) continue;
    throw quotaBreachError({
      quotaId: quota.publicId,
      scope: quota.scope,
      scopeRef: quota.scopeRef,
      metric: quota.metric,
      window: quota.window,
      limit,
      reason: 'count_exceeded',
      used,
    });
  }
};

/**
 * Runs `create` once every `triggers` quota of the project and its
 * organization is below its limit. Under a quota the count and the insert
 * share one transaction holding the owners' locks, organization first, so two
 * creates never both take the last slot.
 */
export const createWithinTriggerQuota = async <T>(args: {
  projectId: number;
  create: (transaction: Transaction | undefined) => Promise<T>;
}): Promise<T> => {
  const { organizationId } = await ownersOf(args);
  const quotas = await triggerQuotas({
    projectId: args.projectId,
    organizationId,
  });
  if (quotas.length === 0) return args.create(undefined);

  log(
    'createWithinTriggerQuota: project=%d quotas=%d',
    args.projectId,
    quotas.length
  );
  return db.sequelize.transaction(async (transaction) => {
    if (organizationId !== null) {
      await lockForTransaction({
        sequelize: db.sequelize,
        transaction,
        namespace: 'organizationTriggerCount',
        id: organizationId,
      });
    }
    await lockForTransaction({
      sequelize: db.sequelize,
      transaction,
      namespace: 'projectTriggerCount',
      id: args.projectId,
    });
    await assertBelowLimits({
      quotas: await triggerQuotas({
        projectId: args.projectId,
        organizationId,
        transaction,
      }),
      transaction,
    });
    return args.create(transaction);
  });
};
