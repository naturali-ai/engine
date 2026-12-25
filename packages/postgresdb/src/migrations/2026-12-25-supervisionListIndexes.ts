import { defineMigration } from '@ttoss/postgresdb';

import {
  dropIndexConcurrently,
  dropIndexStatement,
  existingIndexes,
} from './indexDrop';

const REPLACED = 'supervisions_project_id_idx';
const REPLACEMENT = 'supervisions_project_id_created_at_public_id_idx';

/**
 * The index on `project_id` alone, whose reads one that begins with it answers.
 * That one is built first, or lists would scan the table until `sync` runs.
 */
export const supervisionListIndexes = defineMigration({
  name: '2026-12-25-supervision-list-indexes',
  description: `Builds ${REPLACEMENT}, then drops ${REPLACED} without blocking writes. If it cannot be dropped in time it stays, and the output says so.`,
  isApplied: async (context) => {
    return (await existingIndexes({ context, names: [REPLACED] })).size === 0;
  },
  up: async (context) => {
    context.say(`building ${REPLACEMENT}`);
    await context.run({
      sql: `CREATE INDEX IF NOT EXISTS ${REPLACEMENT}
              ON supervisions (project_id, created_at, public_id)`,
    });
    if (context.dryRun) {
      context.say(`would run ${dropIndexStatement(REPLACED)}`);
      return;
    }
    const failure = await dropIndexConcurrently({ context, name: REPLACED });
    context.say(
      failure
        ? `kept ${REPLACED}: ${failure}. Run by hand: ${dropIndexStatement(REPLACED)}`
        : `dropped ${REPLACED}`
    );
  },
});
