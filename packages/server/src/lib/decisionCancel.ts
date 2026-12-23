import createDebug from 'debug';

import { DomainError } from '../errors';
import {
  announceDecision,
  type DecisionRow,
  decisions,
  mapDecision,
  type MappedDecision,
} from './decisionRecord';
import { cancelOpen, expirePending } from './decisionWrites';

const log = createDebug('naturali-engine:decisions');

const notPending = (row: DecisionRow): DomainError => {
  return new DomainError(
    'DECISION_NOT_PENDING',
    `Decision '${row.publicId}' is ${row.status}, not pending.`,
    { decision_id: row.publicId, status: row.status }
  );
};

/**
 * Settles a decision opened through the API as `cancelled`, which frees what
 * waits on it. A decision the engine opened belongs to the work in its
 * `source`, which alone settles it.
 */
export const cancelDecision = async (args: {
  projectIds?: number[];
  id: string;
  reason: string | null;
}): Promise<MappedDecision> => {
  log('cancelDecision: id=%s', args.id);
  const row = await decisions.getByPublicId({
    projectIds: args.projectIds,
    id: args.id,
  });
  if (row.sourceType) {
    throw new DomainError(
      'DECISION_PRODUCER_OWNED',
      `Decision '${row.publicId}' holds ${row.sourceType} '${row.sourceId}', which settles it.`,
      {
        decision_id: row.publicId,
        source_type: row.sourceType,
        source_id: row.sourceId,
      }
    );
  }
  const now = new Date();
  const written = await cancelOpen({
    decisionDbId: row.id as number,
    reason: args.reason,
    now,
  });
  if (!written) {
    if (await expirePending({ where: { id: row.id }, now })) {
      await announceDecision({ decisionDbId: row.id as number });
    }
    throw notPending(await decisions.reload(row));
  }
  await announceDecision({ decisionDbId: row.id as number });
  return mapDecision(await decisions.reload(row));
};
