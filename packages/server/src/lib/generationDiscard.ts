import createDebug from 'debug';

import { db } from '../db';
import { failUnrunGeneration } from './generationFailure';
import { backgroundGenerations } from './generationQueue';
import { discardItems } from './queue';
import type { StoredError } from './storedError';

const log = createDebug('naturali-engine:generation');

const PURGED: StoredError = {
  code: 'GENERATION_ABORTED',
  message: 'The content of the generation was purged before it started.',
};

/**
 * Ends the turns of `where` still waiting on the queue, for a purge: each
 * item holds the content being erased. Settled before its item goes, so an
 * interruption between the two leaves none running with nothing to start it.
 */
export const discardWaitingTurns = async (args: {
  where: { id?: number; traceId?: number[] };
}): Promise<void> => {
  const waiting = await db.Generation.findAll({
    where: { ...args.where, status: 'running', leaseToken: null },
    attributes: ['publicId'],
    include: [{ model: db.Trace, as: 'trace', attributes: ['publicId'] }],
  });
  log('discardWaitingTurns: waiting=%d', waiting.length);
  if (waiting.length === 0) return;
  for (const { publicId, trace } of waiting) {
    await failUnrunGeneration({
      generationId: publicId,
      tracePublicId: trace.publicId,
      fence: 'unheld',
      error: PURGED,
    });
  }
  await discardItems({
    queue: backgroundGenerations,
    groups: waiting.map(({ publicId }) => {
      return publicId;
    }),
  });
};
