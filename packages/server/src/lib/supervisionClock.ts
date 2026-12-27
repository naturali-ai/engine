import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { loggableError } from './loggableError';
import { createScheduler, createSweep, type Sweep } from './scheduler';
import { claimDue, type Due, findDue, settleStreams } from './supervisionDue';
import { wakeSupervision } from './supervisionEvents';
import { loadSupervision } from './supervisions';
import { createTurns } from './turns';
import { withTimeout } from './withTimeout';

/**
 * Wakes what is due. It says only that somebody should look: what is due is
 * asked again under the lock, so a wake lost, late or repeated decides nothing
 * twice and leaves nothing behind.
 */

const log = createDebug('naturali-engine:supervisions');

const BATCH_LIMIT = 500;
const WAKES_PER_PROJECT = 4;
const SIGNAL_EVERY_MS = 60_000;

/** By then an answer may never come: a connection can end in silence. */
const GIVEN_UP_AFTER_MS = 60_000;

/** Failures printed between two lines. `failed` counts them all. */
const PRINTED_FAILURES = 10;

/** What needs nobody here: it stays due, for the next round or a newer server. */
const PASSES = [
  'SUPERVISION_BUSY',
  'SUPERVISION_KIND_UNSUPPORTED',
  'RESOURCE_NOT_FOUND',
];

/** Half of the connections of the process, so requests keep the other half. */
const wakeWorkers = (): number => {
  const raw = Number(process.env.SUPERVISION_CLOCK_WORKERS);
  if (Number.isInteger(raw) && raw > 0) return raw;
  const { max = 0 } = db.sequelize.options.pool ?? {};
  return Math.max(1, Math.floor(max / 2));
};

const turns = createTurns({ total: wakeWorkers, perKey: WAKES_PER_PROJECT });
const inFlight = new Set<number>();

let signalledAt = 0;
let since = { woken: 0, failed: 0, slowest_ms: 0 };

/**
 * One line a minute, on standard output because `debug` is off in production.
 * An alarm on its absence, outside the process, says that nothing wakes.
 */
const signal = (args: { first?: Due; now: Date }): void => {
  const { first, now } = args;
  const at = now.getTime();
  if (at - signalledAt < SIGNAL_EVERY_MS) return;
  signalledAt = at;
  // eslint-disable-next-line no-console
  console.log(
    JSON.stringify({
      event: 'supervision_clock',
      ...since,
      waiting: inFlight.size,
      due: first?.due ?? 0,
      most_late_ms: Math.max(0, first?.most_late_ms ?? 0),
    })
  );
  since = { woken: 0, failed: 0, slowest_ms: 0 };
};

const reportFailed = (what: string, error: unknown): void => {
  since.failed += 1;
  if (since.failed > PRINTED_FAILURES) return;

  // eslint-disable-next-line no-console
  console.error(`supervision clock, ${what}:`, loggableError(error));
};

const attempt = async (row: Due) => {
  const supervision = await loadSupervision(row.public_id);
  return wakeSupervision({ supervision });
};

const wake = async (row: Due): Promise<void> => {
  try {
    const answer = await withTimeout({
      promise: attempt(row),
      ms: GIVEN_UP_AFTER_MS,
      label: 'its wake',
    });
    if (answer) since.woken += 1;
  } catch (error) {
    if (error instanceof DomainError && PASSES.includes(error.code)) {
      log('wake: id=%s left: %s', row.public_id, error.code);
      return;
    }
    reportFailed(`${row.public_id} was not woken`, error);
  }
};

const search = async (limit: number): Promise<Due[]> => {
  try {
    await settleStreams();
    return await findDue({ limit });
  } catch (error) {
    reportFailed('the search failed', error);
    throw error;
  }
};

/** One round. It signals only once the database answered all it asked. */
export const wakeDueSupervisions = createSweep<Due>({
  log,
  name: 'wakeDueSupervisions',
  inFlight,
  batchLimit: BATCH_LIMIT,
  findDue: async ({ now, limit }) => {
    const started = performance.now();
    const due = await search(limit);
    const took = Math.round(performance.now() - started);
    since.slowest_ms = Math.max(since.slowest_ms, took);
    signal({ first: due[0], now });
    return due;
  },
  idOf: ({ id }) => {
    return id;
  },
  // One that cannot be claimed leaves the rest of the round to go on.
  claim: async ({ row }) => {
    try {
      return await claimDue(row);
    } catch (error) {
      reportFailed(`${row.public_id} was not claimed`, error);
      return false;
    }
  },
  handle: ({ row }) => {
    return turns.run(row.project_id, () => {
      return wake(row);
    });
  },
});

let searchingSince = -Infinity;

/** A search slower than the interval delays the next, until it is given up. */
const oneAtATime: Sweep = async (args) => {
  const at = performance.now();
  if (at - searchingSince < GIVEN_UP_AFTER_MS) return 0;
  searchingSince = at;
  try {
    return await wakeDueSupervisions(args);
  } finally {
    if (searchingSince === at) searchingSince = -Infinity;
  }
};

const scheduler = createScheduler({
  log,
  defaultIntervalMs: 5000,
  envVar: 'SUPERVISION_CLOCK_INTERVAL_MS',
  disabledEnvVar: 'SUPERVISION_CLOCK_DISABLED',
  sweeps: [oneAtATime],
});

/** Called once from `server.ts`. */
export const startSupervisionClock: typeof scheduler.start = (args) => {
  if (process.env.SUPERVISION_CLOCK_DISABLED === 'true') {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ event: 'supervision_clock', disabled: true }));
  }
  scheduler.start(args);
};

export const stopSupervisionClock = scheduler.stop;
