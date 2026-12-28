import { randomUUID } from 'node:crypto';

import createDebug from 'debug';

import type { Transaction } from './dbTransaction';
import { loggableError } from './loggableError';
import { discardItems, enqueue, type Queue, type QueueItem } from './queue';

/**
 * What a deletion releases once its rows are gone (files, stored bytes) is an
 * item of `file_releases` that commits with the delete: the deleting process
 * runs it once committed, and the worker runs what a dead process left
 * (`tests/harness/releaseAtCommit.test.mjs`).
 */

const log = createDebug('naturali-engine:fileRelease');

/** Long enough for the deleting process to run it first. */
const RELEASE_GRACE_MS = 60_000;

const leaseTtlMs = (): number => {
  return 60_000;
};

export const fileReleaseQueue = {
  name: 'file_releases',
  attempts: 'unlimited',
  onInterrupted: 'repeat',
  leaseTtlMs,
} satisfies Queue;

type Payload = Record<string, unknown>;

/** A release: its stored arguments read back, and what it deletes. */
export type Release<A extends Payload> = {
  /** Stored on every item, so permanent. */
  kind: string;
  parse: (payload: Payload) => A;
  run: (args: A) => Promise<void>;
};

const releases = new Map<string, (payload: Payload) => Promise<void>>();

/** Declares a release at module load, so the worker can run its items. */
export const declareRelease = <A extends Payload>(
  release: Release<A>
): Release<A> => {
  if (releases.has(release.kind)) {
    throw new Error(`Release '${release.kind}' is already declared.`);
  }
  releases.set(release.kind, (payload) => {
    return release.run(release.parse(payload));
  });
  return release;
};

/** Runs what a queued item names; a kind nothing declares fails. */
export const runQueuedRelease = async (args: {
  item: QueueItem;
}): Promise<void> => {
  const { args: payload, kind } = args.item.payload;
  const run = releases.get(String(kind));
  if (!run || typeof payload !== 'object' || payload === null) {
    throw new Error(`no release '${String(kind)}' is declared`);
  }
  await run(Object.fromEntries(Object.entries(payload)));
};

/**
 * Queues the release in the delete's transaction. What it answers runs the
 * release once the transaction committed; a failure is left to the worker.
 */
export const queueRelease = async <A extends Payload>(args: {
  release: Release<A>;
  args: A;
  transaction: Transaction;
}): Promise<() => Promise<void>> => {
  const { release, transaction } = args;
  let committed = false;
  transaction.afterCommit(() => {
    committed = true;
  });
  // Its own group, so the process that runs it discards it alone.
  const group = randomUUID();
  await enqueue({
    queue: fileReleaseQueue,
    payload: { kind: release.kind, args: args.args },
    group,
    availableAt: new Date(Date.now() + RELEASE_GRACE_MS),
    transaction,
  });
  return async () => {
    if (!committed) {
      throw new Error(`release '${release.kind}' runs once its delete commits`);
    }
    try {
      await release.run(args.args);
    } catch (error) {
      log('release %s failed: %o', release.kind, loggableError(error));
      return;
    }
    await discardItems({ queue: fileReleaseQueue, groups: [group] });
  };
};

/** The stored list of database ids. */
export const idList = (value: unknown): number[] => {
  if (!Array.isArray(value)) throw new Error('a release names no id list');
  return value.map(Number);
};
