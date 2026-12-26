import { defineMigration } from '@ttoss/postgresdb';

import {
  dropIndexConcurrently,
  dropIndexStatement,
  existingIndexes,
} from './indexDrop';

const INDEX = 'supervisions_project_id_idx';

/**
 * Its reads are of indexes that begin with `project_id`, which `sync` builds
 * next, giving way to writers. Until then a list scans the table.
 */
export const supervisionProjectIndexDropped = defineMigration({
  name: '2026-12-25-supervision-project-index-dropped',
  description: `Drops ${INDEX} without blocking writes. If it cannot be dropped in time it stays, and the output says so.`,
  isApplied: async (context) => {
    return (await existingIndexes({ context, names: [INDEX] })).size === 0;
  },
  up: async (context) => {
    if (context.dryRun) {
      context.say(`would run ${dropIndexStatement(INDEX)}`);
      return;
    }
    const failure = await dropIndexConcurrently({ context, name: INDEX });
    context.say(
      failure
        ? `kept ${INDEX}: ${failure}. Run by hand: ${dropIndexStatement(INDEX)}`
        : `dropped ${INDEX}`
    );
  },
});
