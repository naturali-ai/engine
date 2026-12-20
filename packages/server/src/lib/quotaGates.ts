import createDebug from 'debug';

import { loggableError } from './loggableError';
import { quotaBreachError, type WindowedQuotaBreach } from './quotaBreach';
import {
  evaluateGenerationQuotas,
  evaluateSpendQuotas,
} from './quotaEnforcement';
import { assertSpendPayable } from './spendBindingCharges';

const log = createDebug('naturali-engine:quotaGates');

/**
 * The token/cost check for model spend no agent runs — a chat completion, an
 * eval judge. Only `project`-scope quotas match: an `agent` or `actor` quota
 * caps work attributed to one, and this spend is attributed to neither.
 */
const evaluateProjectSpendQuotas = async (args: {
  projectId: number;
}): Promise<WindowedQuotaBreach | null> => {
  return evaluateSpendQuotas({
    projectId: args.projectId,
    agent: null,
    actor: null,
  });
};

/**
 * Fail-open wrapper around `evaluateGenerationQuotas` for the generation path.
 * An infrastructure error during the check is logged and swallowed so the
 * generation proceeds — a quota is cost control, not authorization, so one
 * window of unmetered spend beats blocking every generation on a DB blip.
 */
export const checkGenerationQuota = async (args: {
  agentId: string;
  projectIds?: number[];
  runProjectId?: number;
  sessionId?: string;
  actorId?: string;
}): Promise<WindowedQuotaBreach | null> => {
  try {
    return await evaluateGenerationQuotas(args);
  } catch (error) {
    log('checkGenerationQuota: failing open %O', loggableError(error));
    return null;
  }
};

/**
 * Refuses agentless spend over an `enforce` token/cost budget; fails open like
 * `checkGenerationQuota`. An embedding asks the spend binding here; a model
 * call asks it where its model is built (`buildPricedModels`); a search's
 * query embedding is charged and never refused.
 */
export const assertProjectSpendWithinQuota = async (args: {
  projectId: number;
  spend: 'embedding' | 'model' | 'search';
}): Promise<void> => {
  if (args.spend === 'embedding') {
    await assertSpendPayable({
      projectId: args.projectId,
      subject: { kind: 'embedding' },
    });
  }
  let breach: WindowedQuotaBreach | null = null;
  try {
    breach = await evaluateProjectSpendQuotas({ projectId: args.projectId });
  } catch (error) {
    log('assertProjectSpendWithinQuota: failing open %O', loggableError(error));
  }
  if (breach) throw quotaBreachError(breach);
};
