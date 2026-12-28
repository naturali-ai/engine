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

/** A stored object's fields; none for anything else. */
export const fieldsOf = (value: unknown): Payload => {
  return Object.fromEntries(Object.entries(Object(value)));
};

/** A stored list's elements; none for anything else. */
export const listOf = (value: unknown): unknown[] => {
  return Object.values(Object(value));
};

/** A stored list of database ids. */
export const idList = (value: unknown): number[] => {
  return listOf(value).map(Number);
};

/**
 * A release, run on its arguments as queued or as stored: it reads each field
 * through `fieldsOf`, `listOf` or `idList`, which take both alike.
 */
export type Release = {
  /** Stored on every item, so permanent. */
  kind: string;
  run: (args: Payload) => Promise<void>;
};

const releases = new Map<string, Release>();

/** Declares a release at module load, so the worker can run its items. */
export const declareRelease = (release: Release): Release => {
  releases.set(release.kind, release);
  return release;
};

/** Runs what a queued item names; a kind nothing declares fails. */
export const runQueuedRelease = async (args: {
  item: QueueItem;
}): Promise<void> => {
  const { args: payload, kind } = args.item.payload;
  const release = releases.get(String(kind));
  if (!release) throw new Error(`no release '${String(kind)}' is declared`);
  await release.run(fieldsOf(payload));
};

/**
 * Queues the release in the delete's transaction. What it answers runs the
 * release once the transaction committed; a failure is left to the worker.
 */
export const queueRelease = async (args: {
  release: Release;
  args: Payload;
  transaction: Transaction;
}): Promise<() => Promise<void>> => {
  const { release, transaction } = args;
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
    try {
      await release.run(args.args);
    } catch (error) {
      log('release %s failed: %o', release.kind, loggableError(error));
      return;
    }
    await discardItems({ queue: fileReleaseQueue, groups: [group] });
  };
};
