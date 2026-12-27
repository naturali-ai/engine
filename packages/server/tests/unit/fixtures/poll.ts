import { performance } from 'node:perf_hooks';
import timers from 'node:timers';

import { authenticatedTestClient } from '../testClient';

/** Long enough for queued work on a loaded runner; a settled read returns at once. */
const BUDGET_MS = 10_000;
const INTERVAL_MS = 25;
/** How long a "nothing more happens" assertion watches. */
export const SETTLE_WINDOW_MS = 500;
const SHOWN_CHARS = 2_000;

/**
 * Taken from the Node modules at import, before a test installs
 * `jest.useFakeTimers`, which freezes `Date` and the global timers: under the
 * fake clock the budget still runs out and the interval still elapses.
 */
const now = performance.now.bind(performance);
const realSetTimeout = timers.setTimeout;

const sleep = () => {
  return new Promise((resolve) => {
    realSetTimeout(resolve, INTERVAL_MS);
  });
};

const shown = (value: unknown): string => {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > SHOWN_CHARS ? `${text.slice(0, SHOWN_CHARS)}…` : text;
};

/**
 * Reads until `pick` finds a value in what was read, within one budget.
 * Exhaustion throws with the last read, so a failure names the state the work
 * stopped in, not only that it stopped.
 */
export const pollFor = async <O, T>(args: {
  read: () => Promise<O> | O;
  pick: (observation: O) => T | undefined;
  /** What else explains an exhausted budget, read once it is. */
  explain?: () => Promise<unknown>;
}): Promise<T> => {
  const startedAt = now();
  for (;;) {
    const observation = await args.read();
    const picked = args.pick(observation);
    if (picked !== undefined) return picked;
    const elapsed = now() - startedAt;
    if (elapsed >= BUDGET_MS) {
      const why = args.explain ? `; ${shown(await args.explain())}` : '';
      throw new Error(
        `poll never settled after ${elapsed} ms; last read: ${shown(observation)}${why}`
      );
    }
    await sleep();
  }
};

/** Reads until `done` holds over the value read; see `pollFor`. */
export const pollUntil = async <T>(args: {
  read: () => Promise<T> | T;
  done: (value: T) => boolean;
  explain?: () => Promise<unknown>;
}): Promise<T> => {
  const settled = await pollFor({
    read: args.read,
    explain: args.explain,
    pick: (value) => {
      return args.done(value) ? { value } : undefined;
    },
  });
  return settled.value;
};

/** GETs `path` until it answers `200` and `predicate` holds over the selected value. */
export const pollGet = async <T>(args: {
  token: string;
  path: string;
  select: (body: Record<string, unknown>) => T;
  predicate: (value: T) => boolean;
}): Promise<T> => {
  const settled = await pollFor({
    read: async () => {
      const res = await authenticatedTestClient(args.token).get(args.path);
      return { path: args.path, status: res.status, body: res.body };
    },
    pick: (res) => {
      if (res.status !== 200) return undefined;
      const value = args.select(res.body);
      return args.predicate(value) ? { value } : undefined;
    },
  });
  return settled.value;
};

/**
 * Runs `check` over fresh reads for a whole window: the assertion that a
 * fire-and-forget path leaves a state alone, which no completion signals.
 */
export const holdsThroughout = async <T>(args: {
  read: () => Promise<T> | T;
  check: (value: T) => void;
}): Promise<void> => {
  const startedAt = now();
  while (now() - startedAt < SETTLE_WINDOW_MS) {
    args.check(await args.read());
    await sleep();
  }
};
