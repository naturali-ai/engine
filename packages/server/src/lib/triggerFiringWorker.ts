/**
 * What runs the firings (`triggerFiringQueue.ts`). Interrupted before its
 * target starts, a firing starts again. After it, a run or generation is found
 * by the id the firing gave it and its outcome recorded; a tool call or a
 * workflow's moves are not repeated, and the firing states it.
 */
import createDebug from 'debug';

import { db } from '../db';
import { runWithCausationChain } from './eventCausation';
import {
  completeItem,
  doublingRetryDelayMs,
  INTERRUPTED,
  type QueueItem,
  registerQueue,
  retryItem,
  startEffect,
} from './queue';
import { openToolContext } from './queuedSecrets';
import type { StoredError } from './storedError';
import { keptPayload, triggerFirings } from './triggerFiringQueue';
import { isOpenFiring, settleFiring } from './triggerFirings';
import { findStartedTarget } from './triggerFiringTargets';

const log = createDebug('naturali-engine:triggers');

/** How long a firing waits to look again at a target another process runs. */
const TARGET_POLL_MS = 5000;

type FiringRow = InstanceType<(typeof db)['TriggerFiring']>;

/** Runs `fn` on the item's firing, in its causal chain, unless it is settled. */
const withOpenFiring = async (args: {
  item: QueueItem;
  fn: (firing: FiringRow) => Promise<void>;
}): Promise<void> => {
  const firing = await db.TriggerFiring.findOne({
    where: { publicId: String(args.item.payload.firing_id) },
  });
  if (!firing || !isOpenFiring(firing)) return;
  await runWithCausationChain({
    chain: firing.causationChain ?? [],
    fn: () => {
      return args.fn(firing);
    },
  });
};

/**
 * Settles the firing with the target an earlier start left, or leaves the item
 * waiting for it. False when none is found.
 */
const followStartedTarget = async (args: {
  item: QueueItem;
  firing: FiringRow;
}): Promise<boolean> => {
  const { firing, item } = args;
  const trigger = await db.Trigger.findByPk(firing.triggerId, {
    attributes: ['targetType'],
    rejectOnEmpty: true,
  });
  const found = await findStartedTarget({
    firingId: firing.publicId,
    targetType: trigger.targetType,
  });
  if (!found) return false;
  log(
    'followStartedTarget: firing=%s settled=%s',
    firing.publicId,
    found.outcome !== null
  );
  if (found.outcome) {
    await settleFiring({ firing, outcome: found.outcome });
    await completeItem({ item });
    return true;
  }
  await retryItem({
    item,
    availableAt: new Date(Date.now() + TARGET_POLL_MS),
    payload: keptPayload(item.payload),
  });
  return true;
};

const start = async (args: {
  item: QueueItem;
  firing: FiringRow;
}): Promise<void> => {
  const { firing, item } = args;
  if (await followStartedTarget(args)) return;
  // Lazy: a static import loads the orchestration engine's graph from the
  // module every process imports first, which breaks its import cycle.
  const { runFiring } = await import('./triggerDispatch');
  await runFiring({
    firing,
    toolContext: openToolContext(item.payload),
    markStarted: () => {
      return startEffect({
        queue: triggerFirings,
        item,
        payload: keptPayload(item.payload),
      });
    },
  });
};

const abandonment = (args: {
  item: QueueItem;
  firing: FiringRow;
}): StoredError => {
  const { firing, item } = args;
  return {
    code: 'TRIGGER_FIRING_ABANDONED',
    message: item.effectStarted
      ? 'Firing was interrupted after its target started and before a result was recorded: it may or may not have taken effect, and it was not started again.'
      : `Firing was interrupted ${item.failures} times before its target started.`,
    meta: { attempts: firing.attempts, target_started: item.effectStarted },
  };
};

registerQueue({
  queue: triggerFirings,
  handle: ({ item }) => {
    return withOpenFiring({
      item,
      fn: (firing) => {
        return start({ item, firing });
      },
    });
  },
  onFailed: ({ item, error }) => {
    return withOpenFiring({
      item,
      fn: async (firing) => {
        if (await followStartedTarget({ item, firing })) return;
        const interrupted =
          item.effectStarted || error.code === INTERRUPTED.code;
        await settleFiring({
          firing,
          outcome: {
            error: interrupted ? abandonment({ item, firing }) : error,
          },
        });
      },
    });
  },
  failedPayload: keptPayload,
  retryDelayMs: doublingRetryDelayMs,
  worker: {
    // A firing holds its place for as long as its target runs.
    batch: () => {
      return 20;
    },
    intervalMs: 1000,
    intervalEnv: 'TRIGGER_WORKER_INTERVAL_MS',
    disabledEnv: 'TRIGGER_WORKER_DISABLED',
  },
});
