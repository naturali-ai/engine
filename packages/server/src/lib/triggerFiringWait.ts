/** How a caller waits for the outcome of a firing some worker runs. */
import { db } from '../db';
import { callerSignal } from './callerSignal';

/** How often a firing run by another process is looked for. */
const POLL_MS = 1000;

const waiting = new Map<string, Set<() => void>>();

/** Wakes this process's callers waiting for the firing. */
export const announceFiringSettled = (firingId: string): void => {
  for (const wake of waiting.get(firingId) ?? []) wake();
};

const settledOrPolled = (firingId: string) => {
  const { promise: woken, resolve: wake } = Promise.withResolvers<void>();
  const timer = setTimeout(wake, POLL_MS);
  const wakes = waiting.get(firingId) ?? new Set();
  waiting.set(firingId, wakes.add(wake));
  return {
    woken,
    release: () => {
      clearTimeout(timer);
      wakes.delete(wake);
      if (wakes.size === 0) waiting.delete(firingId);
    },
  };
};

const isOpen = async (firingId: string): Promise<boolean> => {
  const open = await db.TriggerFiring.count({
    where: { publicId: firingId, status: ['queued', 'running'] },
  });
  return open > 0;
};

/**
 * Resolves once the firing settled, or is gone. A caller that is abandoned
 * stops waiting; the firing goes on.
 */
export const waitForFiring = async (args: {
  firingId: string;
}): Promise<void> => {
  const { firingId } = args;
  for (;;) {
    // Registered before the read, so an outcome written after it wakes this.
    const next = settledOrPolled(firingId);
    try {
      if (!(await isOpen(firingId))) return;
      await next.woken;
    } finally {
      next.release();
    }
    callerSignal()?.throwIfAborted();
  }
};
