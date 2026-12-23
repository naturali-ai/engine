/**
 * What each memory rule did with a turn, kept on the generation under
 * `extraction`, keyed by the rule's id.
 */
import createDebug from 'debug';

import { db } from '../db';
import { suppressContentWrites } from './generationContentSuppression';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:memoryRules');

export type RuleRunSummary = {
  candidates: number;
  created: number;
  superseded: number;
  skipped: number;
};

export const emptySummary = (candidates: number): RuleRunSummary => {
  return { candidates, created: 0, superseded: 0, skipped: 0 };
};

/**
 * Records one rule's outcome beside the others', which run at the same time:
 * the row is locked, so none overwrites another. A generation whose content was
 * purged, or is never stored, records nothing.
 */
export const recordRuleOutcome = async (args: {
  generationPublicId: string;
  rulePublicId: string;
  outcome: RuleRunSummary & { error?: StoredError };
}): Promise<void> => {
  const { generationPublicId, outcome, rulePublicId } = args;
  log(
    'recordRuleOutcome: generation=%s rule=%s',
    generationPublicId,
    rulePublicId
  );
  await db.sequelize.transaction(async (transaction) => {
    const generation = await db.Generation.findOne({
      where: { publicId: generationPublicId },
      lock: transaction.LOCK.NO_KEY_UPDATE,
      transaction,
    });
    if (!generation || generation.contentRedactedAt !== null) return;
    const updates: Record<string, unknown> = {
      extraction: { ...generation.extraction, [rulePublicId]: outcome },
    };
    await suppressContentWrites({
      agentDbId: generation.agentId,
      projectDbId: generation.projectId,
      alreadyRedacted: false,
      updates,
    });
    await generation.update(updates, { transaction });
  });
};
