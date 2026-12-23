import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { emitActivityEntry } from './activity';
import type { Transaction } from './dbTransaction';
import { loggableError } from './loggableError';
import { createScheduler, type Sweep } from './scheduler';
import { createFiringRecord, recordRefusedFiring } from './triggerFirings';
import { settleUnqueuedFirings } from './triggerUnqueuedFirings';
import { computeNextFireAt } from './triggerValidation';

const log = createDebug('naturali-engine:triggers');

const BATCH_LIMIT = 20;

type TriggerRow = InstanceType<(typeof db)['Trigger']>;

/**
 * A schedule that may fire. A paused project's are not fired at all, rather
 * than fired and refused: a `* * * * *` trigger would otherwise write a failed
 * firing every minute of the pause. Its resume re-anchors them.
 */
const mayFire = () => {
  return {
    type: 'schedule',
    active: true,
    projectId: {
      [Op.notIn]: db.sequelize.literal(
        '(SELECT "id" FROM "projects" WHERE "paused_at" IS NOT NULL)'
      ),
    },
  };
};

/** The next occurrence after `now`, or null for a stored cron that has none. */
const nextOccurrence = (args: {
  trigger: TriggerRow;
  now: Date;
}): Date | null => {
  const { now, trigger } = args;
  if (!trigger.cron) return null;
  try {
    return computeNextFireAt(trigger.cron, now);
  } catch (error) {
    log(
      'nextOccurrence: invalid cron trigger=%s %o',
      trigger.publicId,
      loggableError(error)
    );
    return null;
  }
};

/**
 * What the due occurrence writes: its firing, or the refusal nobody else would
 * see.
 */
const firingWriteOf = async (trigger: TriggerRow) => {
  // Lazy so this scheduler stays off the orchestrations↔engine import cycle,
  // matching the `/hooks` router. A static import front-loads triggerDispatch's
  // graph at app init and 500s every orchestration-run POST.
  const { prepareFiring } = await import('./triggerDispatch');
  try {
    const firing = await prepareFiring({
      triggerPublicId: trigger.publicId as string,
      source: 'schedule',
      fireInput: null,
    });
    return {
      refused: false,
      write: async (transaction: Transaction) => {
        await createFiringRecord({ ...firing, transaction });
      },
    };
  } catch (error) {
    return {
      refused: true,
      write: async (transaction: Transaction) => {
        await recordRefusedFiring({
          trigger,
          source: 'schedule',
          input: (trigger.input as Record<string, unknown> | null) ?? null,
          error,
          transaction,
        });
      },
    };
  }
};

/**
 * Fires one due trigger: `next_fire_at` advances in the transaction that stores
 * the firing, so an occurrence is never spent without one. The advance is a
 * conditional `UPDATE` on the value read, so of overlapping ticks or instances
 * one fires it.
 */
const fireSchedule = async (args: {
  trigger: TriggerRow;
  now: Date;
}): Promise<boolean> => {
  const { trigger } = args;
  const nextFireAt = nextOccurrence(args);
  if (!nextFireAt) return false;
  const firing = await firingWriteOf(trigger);
  const fired = await db.sequelize.transaction(async (transaction) => {
    const [advanced] = await db.Trigger.update(
      { nextFireAt },
      {
        where: {
          ...mayFire(),
          id: trigger.id as number,
          nextFireAt: trigger.nextFireAt,
        },
        transaction,
      }
    );
    if (advanced === 0) return false;
    await firing.write(transaction);
    return true;
  });
  if (fired && !firing.refused) {
    void emitActivityEntry({
      projectId: trigger.projectId as number,
      kind: 'schedule_fired',
      summary: `Schedule trigger '${trigger.publicId as string}' fired`,
      refId: trigger.publicId as string,
    });
  }
  return fired;
};

/**
 * Fires every schedule trigger that is due, answering how many. Recomputing
 * from `now`, not from the missed due time, is the misfire-coalescing rule:
 * occurrences missed while the server was down collapse into one catch-up
 * firing. A trigger that fails stays due, and holds back no other.
 */
export const fireDueTriggers: Sweep = async (args) => {
  const now = args?.now ?? new Date();
  const due = await db.Trigger.findAll({
    where: { ...mayFire(), nextFireAt: { [Op.lte]: now } },
    order: [['nextFireAt', 'ASC']],
    limit: BATCH_LIMIT,
  });
  let fired = 0;
  for (const trigger of due) {
    try {
      if (await fireSchedule({ trigger, now })) fired += 1;
    } catch (error) {
      log(
        'fireDueTriggers: trigger=%s failed %o',
        trigger.publicId,
        loggableError(error)
      );
    }
  }
  return fired;
};

const scheduler = createScheduler({
  log,
  defaultIntervalMs: 30000,
  envVar: 'NATURALI_ENGINE_TRIGGER_SCHEDULER_INTERVAL_MS',
  disabledEnvVar: 'NATURALI_ENGINE_TRIGGER_SCHEDULER_DISABLED',
  sweeps: [fireDueTriggers, settleUnqueuedFirings],
});

/**
 * Starts the background trigger scheduler loop. Called once from `server.ts` at
 * startup; unit tests never import the server entrypoint, so the timer is not
 * created during tests (they drive {@link fireDueTriggers} directly). Disabled
 * with `NATURALI_ENGINE_TRIGGER_SCHEDULER_DISABLED=true`; interval from
 * `NATURALI_ENGINE_TRIGGER_SCHEDULER_INTERVAL_MS` (default 30s). The timer is unref'd so it
 * never keeps the process alive, and repeated calls are a no-op.
 */
export const startTriggerScheduler = scheduler.start;
