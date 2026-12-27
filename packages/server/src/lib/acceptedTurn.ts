import createDebug from 'debug';

import type { GenerationIds } from './agentGenerationTypes';
import { outliveCaller } from './callerSignal';
import { loggableError } from './loggableError';

const log = createDebug('naturali-engine:accepted-turn');

/**
 * Starts a turn in the background, outliving its caller, and answers once its
 * generation record exists, so the handle is pollable at once. A refusal before the record
 * (an unknown, closed or busy target) rejects, as it would in the blocking
 * mode; a failure after it is recorded on the generation. One that settles
 * with no record of its own answers what `start` did.
 */
export const acceptTurn = <Settled extends GenerationIds>(args: {
  start: (onRecorded: (ids: GenerationIds) => void) => Promise<Settled>;
}): Promise<GenerationIds | Settled> => {
  return new Promise((resolve, reject) => {
    let accepted = false;
    outliveCaller(() => {
      return args.start((ids) => {
        accepted = true;
        resolve(ids);
      });
    })
      .then((settled) => {
        // The depth guard's refusal, or a repeat of a turn already started,
        // still names the generation it answered with.
        if (!accepted) resolve(settled);
      })
      .catch((error: unknown) => {
        if (!accepted) {
          reject(error);
          return;
        }
        log('acceptTurn: background turn failed %o', loggableError(error));
      });
  });
};
