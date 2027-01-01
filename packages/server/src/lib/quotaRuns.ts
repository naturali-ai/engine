/**
 * The `runs` quota gate: asked where a generation is admitted
 * (`evaluateGenerationQuotas`), where a tool execution is metered
 * (`usageToolRecording.ts`) and where a direct knowledge search is
 * (`usageSearchRecording.ts`), so every run, and every next step of work in
 * motion, crosses it. `tests/harness/runQuotaChokepoint.test.mjs` holds the three.
 */
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type { CallSubject } from './callSubject';
import { loggableError } from './loggableError';
import {
  limitBreach,
  quotaBreachError,
  type WindowedQuotaBreach,
} from './quotaBreach';
import { fireQuotaExceeded } from './quotaEvents';
import { RUNS_METRIC, usedRuns } from './quotaRunCount';
import { type QuotaWindow, windowKeyFor } from './quotaWindows';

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
  return limitBreach({ quota, used, now });
};

/**
 * The `runs` quotas a run in `projectId` answers to, its project's and its
 * organization's. Every one is evaluated, so each fires; the project's breach
 * is answered first. A `search` answers only to those that count searches.
 */
export const evaluateRunQuotas = async (args: {
  subject: CallSubject;
  search?: boolean;
}): Promise<WindowedQuotaBreach | null> => {
  const { projectId } = args.subject;
  const project = await db.Project.findByPk(projectId, {
    attributes: ['organizationId'],
  });
  const organizationId = project?.organizationId ?? null;
  const owners: Array<Record<string, number>> = [{ projectId }];
  if (organizationId !== null) owners.push({ organizationId });
  const quotas = (await db.Quota.findAll({
    where: {
      metric: RUNS_METRIC,
      [Op.or]: owners,
      ...(args.search ? { countSearches: true } : {}),
    },
  })) as QuotaInstance[];
  if (quotas.length === 0) return null;

  log('evaluateRunQuotas: project=%d quotas=%d', projectId, quotas.length);
  const now = new Date();
  const breaches: WindowedQuotaBreach[] = [];
  for (const quota of quotas) {
    const breach = await evaluateRunQuota({ quota, projectId, now });
    if (breach) breaches.push(breach);
  }
  const projectBreach = breaches.find((breach) => {
    return breach.scope !== 'organization';
  });
  return projectBreach ?? breaches[0] ?? null;
};

/**
 * Refuses a run over an `enforce` `runs` quota. The quota fails open on an infrastructure
 * error, as every quota gate does: a quota is cost control, not
 * authorization.
 */
export const assertRunWithinQuota = async (args: {
  subject: CallSubject;
  search?: boolean;
}): Promise<void> => {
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

/** {@link assertRunWithinQuota} for a search, which only a quota with `count_searches` counts. */
export const assertSearchWithinQuota = (args: {
  subject: CallSubject;
}): Promise<void> => {
  return assertRunWithinQuota({ ...args, search: true });
};
