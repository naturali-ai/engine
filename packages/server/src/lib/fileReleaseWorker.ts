// Side-effect imports declaring every release, so each process running the
// queue runs them all.
import './storageRelease';
import './systemFileRelease';

import { fileReleaseQueue, runQueuedRelease } from './fileRelease';
import { doublingRetryDelayMs, registerQueue } from './queue';

registerQueue({
  queue: fileReleaseQueue,
  handle: runQueuedRelease,
  retryDelayMs: doublingRetryDelayMs,
  worker: {
    batch: () => {
      return 20;
    },
    intervalMs: 5000,
    intervalEnv: 'FILE_RELEASE_WORKER_INTERVAL_MS',
  },
});
