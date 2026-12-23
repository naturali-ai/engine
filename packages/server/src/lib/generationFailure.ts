/** Fails a generation whose own process is not there to. */
import { DomainError } from '../errors';
import { settleGeneration } from './generationSettle';
import { type StoredError, toStoredErrorKeepingMessage } from './storedError';
import { recordTraceError } from './traceWrite';

export const generationInterrupted = (generationId: string): StoredError => {
  return toStoredErrorKeepingMessage({
    error: new DomainError(
      'GENERATION_INTERRUPTED',
      'The process running the generation stopped renewing its lease.',
      { generation_id: generationId }
    ),
    code: 'GENERATION_INTERRUPTED',
  });
};

/** True when this call settled it. */
export const failUnrunGeneration = (args: {
  generationId: string;
  tracePublicId: string;
  fence: 'expired' | 'unheld';
  now?: Date;
  error: StoredError;
}): Promise<boolean> => {
  const { error } = args;
  return settleGeneration({
    generationId: args.generationId,
    fence: args.fence,
    now: args.now,
    outcome: { status: 'failed', error },
    effects: () => {
      return [recordTraceError({ traceId: args.tracePublicId, error })];
    },
  });
};
