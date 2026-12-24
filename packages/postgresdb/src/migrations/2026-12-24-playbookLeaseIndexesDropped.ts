import { defineMigration } from '@ttoss/postgresdb';

import {
  dropIndexConcurrently,
  dropIndexStatement,
  existingIndexes,
} from './indexDrop';

/**
 * Indexes of playbook executions and exports by status and lease, which only
 * a sweep for work no queue item names read. The queue item holds the lease,
 * and the release before runs its sweep without them.
 */
const INDEXES = [
  'playbook_executions_status_lease_idx',
  'playbook_exports_status_lease_idx',
] as const;

/** A drop that times out is tried again after the others, up to this many passes. */
const PASSES = 3;

export const playbookLeaseIndexesDropped = defineMigration({
  name: '2026-12-24-playbook-lease-indexes-dropped',
  description:
    'Drops the indexes of playbook executions and exports by status and lease, one at a time and without blocking writes. One that cannot be dropped in time stays, and the output says so.',
  isApplied: async (context) => {
    return (await existingIndexes({ context, names: INDEXES })).size === 0;
  },
  up: async (context) => {
    const existing = await existingIndexes({ context, names: INDEXES });
    let pending = INDEXES.filter((name) => {
      return existing.has(name);
    });
    for (let pass = 1; pass <= PASSES && pending.length > 0; pass += 1) {
      const failed: typeof pending = [];
      for (const name of pending) {
        if (context.dryRun) {
          context.say(`would run ${dropIndexStatement(name)}`);
          continue;
        }
        const failure = await dropIndexConcurrently({ context, name });
        if (!failure) {
          context.say(`dropped ${name}`);
        } else if (pass < PASSES) {
          failed.push(name);
        } else {
          context.say(
            `kept ${name}: ${failure}. Run by hand: ${dropIndexStatement(name)}`
          );
        }
      }
      pending = failed;
    }
  },
});
