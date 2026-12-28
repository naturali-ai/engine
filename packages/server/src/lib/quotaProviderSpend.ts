/**
 * The `cost_usd` quotas that count only some providers, asked where a model
 * call names its providers (`buildPricedModels`), so every model call (a
 * turn, an internal step, a completion, a judge) crosses it, and a cap on one
 * provider never refuses spend on another.
 */
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type { CallSubject } from './callSubject';
import { loggableError } from './loggableError';
import { quotaBreachError, type WindowedQuotaBreach } from './quotaBreach';
import { evaluateGenerationQuota, firstBreach } from './quotaEnforcement';
import { countedProviderIds, targetsProviders } from './quotaProviderSelector';

const log = createDebug('naturali-engine:quotas');

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

const evaluateProviderSpendQuotas = async (args: {
  projectId: number;
  aiProviderIds: Array<number | null>;
}): Promise<WindowedQuotaBreach | null> => {
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['organizationId'],
  });
  const owners: Array<Record<string, number>> = [{ projectId: args.projectId }];
  if (project?.organizationId != null) {
    owners.push({ organizationId: project.organizationId });
  }
  const quotas = (
    (await db.Quota.findAll({
      where: { metric: 'cost_usd', [Op.or]: owners },
    })) as QuotaInstance[]
  ).filter(targetsProviders);
  if (quotas.length === 0) return null;

  log(
    'evaluateProviderSpendQuotas: project=%d quotas=%d',
    args.projectId,
    quotas.length
  );
  const now = new Date();
  const breaches: WindowedQuotaBreach[] = [];
  for (const quota of quotas) {
    const counted = await countedProviderIds({
      quota,
      aiProviderIds: args.aiProviderIds,
    });
    if (counted.size === 0) continue;
    const breach = await evaluateGenerationQuota({
      quota,
      agentInternalId: null,
      actorInternalId: null,
      actorGroupId: null,
      projectId: args.projectId,
      now,
    });
    if (breach) breaches.push(breach);
  }
  return firstBreach(breaches);
};

/**
 * Refuses a model call on a provider whose `enforce` cap is reached. Fails
 * open on an infrastructure error, as every quota gate does: a quota is cost
 * control, not authorization.
 */
export const assertProviderSpendWithinQuota = async (args: {
  subject: CallSubject;
  aiProviderIds: Array<number | null>;
}): Promise<void> => {
  let breach: WindowedQuotaBreach | null;
  try {
    breach = await evaluateProviderSpendQuotas({
      projectId: args.subject.projectId,
      aiProviderIds: args.aiProviderIds,
    });
  } catch (error) {
    if (error instanceof DomainError) throw error;
    log(
      'assertProviderSpendWithinQuota: failing open %O',
      loggableError(error)
    );
    return;
  }
  if (breach) throw quotaBreachError(breach);
};
