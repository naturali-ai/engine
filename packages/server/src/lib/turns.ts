/**
 * Limits how much of something this process does at once, in all and for each
 * key, and keys with something to do take turns.
 */
export const createTurns = (args: {
  /** Asked at each turn. */
  total: () => number;
  perKey: number;
}) => {
  const { total, perKey } = args;
  const running = new Map<number, number>();
  /** The key first in line is first here. */
  const waiting = new Map<number, (() => void)[]>();
  let count = 0;

  const tally = (key: number, change: 1 | -1): void => {
    count += change;
    const left = (running.get(key) ?? 0) + change;
    if (left === 0) running.delete(key);
    else running.set(key, left);
  };

  const beginNext = (): void => {
    if (count >= total()) return;
    for (const [key, line] of waiting) {
      if ((running.get(key) ?? 0) >= perKey) continue;
      const begin = line.shift();
      waiting.delete(key);
      if (line.length > 0) waiting.set(key, line);
      tally(key, 1);
      begin?.();
      return;
    }
  };

  return {
    run: async <T>(key: number, task: () => Promise<T>): Promise<T> => {
      await new Promise<void>((begin) => {
        const line = waiting.get(key);
        if (line) line.push(begin);
        else waiting.set(key, [begin]);
        beginNext();
      });
      try {
        return await task();
      } finally {
        tally(key, -1);
        beginNext();
      }
    },
  };
};
