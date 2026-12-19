/**
 * The `runs` quota gate: asked where a generation is admitted
 * (`evaluateGenerationQuotas`) and where a tool execution is metered
 * (`usageToolRecording.ts`), so every run, and every next step of work in
 * motion, crosses it. `tests/harness/runQuotaChokepoint.test.mjs` holds both.
 */
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { loggableError } from './loggableError';
import { quotaBreachError, type WindowedQuotaBreach } from './quotaBreach';
import { fireQuotaExceeded } from './quotaEvents';
import { RUNS_METRIC, usedRuns } from './quotaRunCount';
import {
  type QuotaWindow,
  retryAfterSeconds,
  windowKeyFor,
  windowResetsAt,
} from './quotaWindows';
import { assertSpendPayable } from './spendBindingCharges';

const log = createDebug('naturali-engine:quotas');

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

/**
 * One quota against the run about to start: refused when the window already
 * holds `limit` runs. A breach fires `quotas.exceeded` once per window in the
 * run's project; a `monitor` quota that already fired this window counts
 * nothing.
 */
const evaluateRunQuota = async (args: {
  quota: QuotaInstance;
  projectId: number;
  now: Date;
}): Promise<WindowedQuotaBreach | null> => {
  const { quota, now } = args;
  const window = quota.window as QuotaWindow;
  if (
    quota.mode === 'monitor' &&
    quota.firedWindowKey === windowKeyFor({ window, now })
  ) {
    return null;
  }
  const { windowKey, used } = await usedRuns({ quota, now });
  const limit = Number(quota.limit);
  if (used < limit) return null;

  await fireQuotaExceeded({
    quota,
    projectId: args.projectId,
    windowKey,
    observedValue: used,
    now,
  });
  if (quota.mode !== 'enforce') return null;
  const resetsAt = windowResetsAt({ window, now });
  return {
    quotaId: quota.publicId,
    scope: quota.scope,
    scopeRef: quota.scopeRef,
    metric: quota.metric,
    window: quota.window,
    limit,
    resetsAt,
    retryAfter: retryAfterSeconds({ resetsAt, now }),
    reason: 'limit_exceeded',
    used,
  };
};

/**
 * The `runs` quotas a run in `projectId` answers to, its project's and its
 * organization's. Every one is evaluated, so each fires; the project's breach
 * is answered first.
 */
export const evaluateRunQuotas = async (args: {
  projectId: number;
}): Promise<WindowedQuotaBreach | null> => {
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['organizationId'],
  });
  const organizationId = project?.organizationId ?? null;
  const owners: Array<Record<string, number>> = [{ projectId: args.projectId }];
  if (organizationId !== null) owners.push({ organizationId });
  const quotas = (await db.Quota.findAll({
    where: { metric: RUNS_METRIC, [Op.or]: owners },
  })) as QuotaInstance[];
  if (quotas.length === 0) return null;

  log('evaluateRunQuotas: project=%d quotas=%d', args.projectId, quotas.length);
  const now = new Date();
  const breaches: WindowedQuotaBreach[] = [];
  for (const quota of quotas) {
    const breach = await evaluateRunQuota({
      quota,
      projectId: args.projectId,
      now,
    });
    if (breach) breaches.push(breach);
  }
  const projectBreach = breaches.find((breach) => {
    return breach.scope !== 'organization';
  });
  return projectBreach ?? breaches[0] ?? null;
};

/**
 * Refuses a run its organization's spend binding cannot pay, then one over
 * an `enforce` `runs` quota. The quota fails open on an infrastructure
 * error, as every quota gate does: a quota is cost control, not
 * authorization.
 */
export const assertRunWithinQuota = async (args: {
  projectId: number;
}): Promise<void> => {
  await assertSpendPayable(args);
  let breach: WindowedQuotaBreach | null;
  try {
    breach = await evaluateRunQuotas(args);
  } catch (error) {
    if (error instanceof DomainError) throw error;
    log('assertRunWithinQuota: failing open %O', loggableError(error));
    return;
  }
  if (breach) throw quotaBreachError(breach);
};
