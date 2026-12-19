import createDebug from 'debug';

import { loggableError } from './loggableError';
import { quotaBreachError, type WindowedQuotaBreach } from './quotaBreach';
import {
  evaluateGenerationQuotas,
  evaluateSpendQuotas,
} from './quotaEnforcement';
import { assertSpendPayable, isSpendRefusal } from './spendBindingCharges';

const log = createDebug('naturali-engine:quotaGates');

/**
 * The token/cost check for model spend no agent runs — a chat completion, an
 * eval judge. Only `project`-scope quotas match: an `agent` or `actor` quota
 * caps work attributed to one, and this spend is attributed to neither.
 */
export const evaluateProjectSpendQuotas = async (args: {
  projectId: number;
}): Promise<WindowedQuotaBreach | null> => {
  await assertSpendPayable({ projectId: args.projectId });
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
 * window of unmetered spend beats blocking every generation on a DB blip. A
 * spend binding's refusal is never swallowed.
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
    if (isSpendRefusal(error)) throw error;
    log('checkGenerationQuota: failing open %O', loggableError(error));
    return null;
  }
};

/**
 * Refuses agentless model spend over an `enforce` token/cost budget; fails open
 * like `checkGenerationQuota`.
 */
export const assertProjectSpendWithinQuota = async (args: {
  projectId: number;
}): Promise<void> => {
  let breach: WindowedQuotaBreach | null = null;
  try {
    breach = await evaluateProjectSpendQuotas(args);
  } catch (error) {
    if (isSpendRefusal(error)) throw error;
    log('assertProjectSpendWithinQuota: failing open %O', loggableError(error));
  }
  if (breach) throw quotaBreachError(breach);
};
