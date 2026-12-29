import createDebug from 'debug';

import { assertActorSpendPayable } from './actorSpendBindingCharges';
import type { CallSubject } from './callSubject';
import { loggableError } from './loggableError';
import { quotaBreachError, type WindowedQuotaBreach } from './quotaBreach';
import {
  evaluateGenerationQuotas,
  evaluateSpendQuotas,
} from './quotaEnforcement';
import { assertSpendPayable } from './spendBindingCharges';

const log = createDebug('naturali-engine:quotaGates');

/**
 * Fail-open wrapper around `evaluateGenerationQuotas` for the generation path.
 * An infrastructure error during the check is logged and swallowed so the
 * generation proceeds — a quota is cost control, not authorization, so one
 * window of unmetered spend beats blocking every generation on a DB blip.
 */
export const checkGenerationQuota = async (args: {
  subject: CallSubject;
}): Promise<WindowedQuotaBreach | null> => {
  try {
    return await evaluateGenerationQuotas(args);
  } catch (error) {
    log('checkGenerationQuota: failing open %O', loggableError(error));
    return null;
  }
};

/**
 * Refuses new work of `subject`, a turn or a direct tool call, over an
 * `enforce` quota or its actor's credit, before anything runs.
 */
export const assertSubjectAdmitted = async (args: {
  subject: CallSubject;
}): Promise<void> => {
  const breach = await checkGenerationQuota(args);
  if (breach) throw quotaBreachError(breach);
  await assertActorSpendPayable(args);
};

/**
 * Refuses spend no turn admits over an `enforce` token/cost budget matching
 * its subject; fails open like `checkGenerationQuota`. Its actor's spend
 * binding is asked here; an embedding asks the organization's spend binding
 * here; a model call asks it where its model is built (`buildPricedModels`);
 * a search's query embedding is charged and never refused by it.
 */
export const assertProjectSpendWithinQuota = async (args: {
  subject: CallSubject;
  spend: 'embedding' | 'model' | 'search';
}): Promise<void> => {
  const { subject } = args;
  if (args.spend === 'embedding') {
    await assertSpendPayable({ subject, spend: { kind: 'embedding' } });
  }
  await assertActorSpendPayable({ subject });
  let breach: WindowedQuotaBreach | null = null;
  try {
    breach = await evaluateSpendQuotas({ subject });
  } catch (error) {
    log('assertProjectSpendWithinQuota: failing open %O', loggableError(error));
  }
  if (breach) throw quotaBreachError(breach);
};
