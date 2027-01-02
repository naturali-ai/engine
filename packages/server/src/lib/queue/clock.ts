import { runAsJob } from '../requestCorrelation';
import type { QueueConsumer } from './types';

type Polled = { consumer: QueueConsumer; intervalMs: number; nextAt: number };

/**
 * One timer for every queue: a tick names all the queues whose interval has
 * elapsed, so that polling one more adds no timer and no statement. Each keeps
 * to multiples of its interval since the start, where those of different
 * intervals meet. Ticks do not wait for one another.
 */
export const startClock = (args: {
  polled: Array<{ consumer: QueueConsumer; intervalMs: number }>;
  tick: (consumers: QueueConsumer[]) => void;
}): { stop: () => void } => {
  const startedAt = performance.now();
  const polled: Polled[] = args.polled.map((entry) => {
    return { ...entry, nextAt: startedAt };
  });
  let timer: ReturnType<typeof setTimeout> | undefined;

  const run = () => {
    const now = performance.now();
    const elapsed = polled.filter((entry) => {
      return entry.nextAt <= now;
    });
    for (const entry of elapsed) {
      const periods = Math.floor((now - startedAt) / entry.intervalMs) + 1;
      entry.nextAt = startedAt + periods * entry.intervalMs;
    }
    const nextAt = Math.min(
      ...polled.map((entry) => {
        return entry.nextAt;
      })
    );
    timer = setTimeout(run, nextAt - now);
    timer.unref();
    // A timer may fire a fraction of a millisecond early.
    if (elapsed.length === 0) return;
    runAsJob(() => {
      args.tick(
        elapsed.map(({ consumer }) => {
          return consumer;
        })
      );
    });
  };

  if (polled.length > 0) run();
  return {
    stop: () => {
      clearTimeout(timer);
    },
  };
};
