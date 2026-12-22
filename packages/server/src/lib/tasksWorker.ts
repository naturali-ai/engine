/** What runs the items a task keeps on the internal queue. */
import createDebug from 'debug';

import { runWithCausationChain } from './eventCausation';
import { loggableError } from './loggableError';
import {
  discardItems,
  type Queue,
  type QueueItem,
  registerQueue,
} from './queue';
import {
  abandonStateAutomation,
  runStateAutomation,
  settleRunWait,
} from './tasksAutomation';
import { passTaskDeadline, taskDeadlineQueue } from './tasksDeadlines';
import {
  readDispatchPayload,
  readRunWaitPayload,
  taskDispatchQueue,
  taskRunWaitQueue,
} from './tasksQueue';

const log = createDebug('naturali-engine:tasks');

/** Claimed per drain; a dispatch may hold its place for as long as a turn. */
const BATCH = 20;
const DISPATCH_INTERVAL_MS = 1000;
const RETRY_BASE_MS = 5000;

const batch = () => {
  return BATCH;
};

const retryDelayMs = ({ failures }: { failures: number }) => {
  return RETRY_BASE_MS * 2 ** (failures - 1);
};

/** The task records the failure; the item, which holds credentials, is dropped. */
const abandon = async (args: { queue: Queue; item: QueueItem }) => {
  const { item, queue } = args;
  await abandonStateAutomation({ payload: readDispatchPayload(item.payload) });
  await discardItems({ queue, groups: item.group ? [item.group] : [] });
};

registerQueue({
  queue: taskDispatchQueue,
  handle: ({ item }) => {
    const payload = readDispatchPayload(item.payload);
    return runWithCausationChain({
      chain: payload.causationChain,
      fn: () => {
        return runStateAutomation({ payload, item });
      },
    });
  },
  retryDelayMs,
  onFailed: ({ item }) => {
    return abandon({ queue: taskDispatchQueue, item });
  },
  worker: { batch, intervalMs: DISPATCH_INTERVAL_MS },
});

registerQueue({
  queue: taskRunWaitQueue,
  handle: ({ item }) => {
    const wait = readRunWaitPayload(item.payload);
    return runWithCausationChain({
      chain: wait.causationChain,
      fn: () => {
        return settleRunWait({ wait });
      },
    });
  },
  retryDelayMs,
  onFailed: ({ item }) => {
    return abandon({ queue: taskRunWaitQueue, item });
  },
  worker: { batch, intervalMs: DISPATCH_INTERVAL_MS },
});

registerQueue({
  queue: taskDeadlineQueue,
  handle: ({ item }) => {
    return passTaskDeadline({ payload: item.payload });
  },
  retryDelayMs,
  onFailed: async ({ item, error }) => {
    log('deadline %s dropped %o', item.publicId, loggableError(error));
  },
  worker: {
    batch,
    intervalMs: 5000,
    intervalEnv: 'TASKS_SCHEDULER_INTERVAL_MS',
  },
});
