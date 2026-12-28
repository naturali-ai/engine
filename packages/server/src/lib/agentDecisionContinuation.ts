import { db } from '../db';
import { readWorkAuthority } from './actorAuthority';
import { reactsToExpiredDecision } from './agentDecisionExpiry';
import { expireChainIfSettled } from './generationChains';
import { agentReferences } from './resourceReferences';
import { forWork, type WorkAuthority } from './workAuthority';

/**
 * The generation a settled decision continues: the one that asked it, either
 * by a held tool call (`agentToolApprovalContinuation.ts`) or by asking a
 * person (`agentQuestionContinuation.ts`).
 */
export type ContinuedWork = {
  /** The decision's public id. */
  id: string;
  generationId: string | null;
  agentId: string | null;
};

/**
 * The continuation's authority: the one the asking generation stores. The
 * decision can sit pending for days, so it comes from the row, not the
 * answering request: the answerer decided *what*, not *as whom*. Null when
 * there is no asking generation.
 */
export const resolveContinuationAuthority = async (args: {
  item: ContinuedWork;
}): Promise<WorkAuthority | null> => {
  if (!args.item.generationId) return null;
  const asking = await db.Generation.findOne({
    where: { publicId: args.item.generationId },
    attributes: ['authority'],
  });
  const authority = await readWorkAuthority(asking?.authority);
  return authority ? forWork({ authority, work: args.item.id }) : null;
};

/**
 * Whether the agent wants an expired decision reported back to it, read off
 * the agent as it stands now: the decision can sit pending for days. An agent
 * that no longer exists cannot react, so a missing row terminates.
 */
export const reportsExpiryToAgent = async (args: {
  item: ContinuedWork;
  projectInternalId: number;
}): Promise<boolean> => {
  if (!args.item.agentId) return false;
  const agent = await agentReferences.find({
    id: args.item.agentId,
    projectId: args.projectInternalId,
    reach: 'project',
  });
  return reactsToExpiredDecision(agent?.onDecisionExpiry);
};

/**
 * Records a terminal expiry on the chain the asking generation belonged to.
 * A chain whose root asked has no row (the first continuation creates it), so
 * this only fires for a chain that had already grown.
 */
export const recordChainExpiry = async (item: ContinuedWork): Promise<void> => {
  if (!item.generationId) return;
  const generation = await db.Generation.findOne({
    where: { publicId: item.generationId },
    attributes: ['rootGenerationId'],
  });
  if (!generation?.rootGenerationId) return;
  await expireChainIfSettled({
    rootGenerationId: generation.rootGenerationId,
  });
};
