import type { CallSubject } from './callSubject';
import { assertProjectSpendWithinQuota } from './quotaGates';
import { assertStorageQuota } from './quotaStorage';

/**
 * The caps a caller-driven corpus write answers to: it stores `addedBytes` and
 * embeds them for `subject`, so it is refused over the storage cap, a
 * token/cost budget, or spend its payer cannot pay.
 */
export const assertCorpusWriteQuotas = async (args: {
  subject: CallSubject;
  addedBytes: number;
}): Promise<void> => {
  await assertStorageQuota({
    projectId: args.subject.projectId,
    addedBytes: args.addedBytes,
    organizationCap: 'refuses',
  });
  await assertProjectSpendWithinQuota({
    subject: args.subject,
    spend: 'embedding',
  });
};
