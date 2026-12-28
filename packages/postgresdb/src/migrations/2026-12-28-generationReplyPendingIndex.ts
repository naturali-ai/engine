import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { buildIndexConcurrently, validIndexes } from './indexBuild';

/** The model's index; `sync` finds it by name and builds no second one. */
const INDEX = 'generations_reply_pending_completed_at_idx';

const indexable = (context: MigrationContext) => {
  return context.columnExists({
    table: 'generations',
    column: 'reply_pending',
  });
};

/**
 * Built here rather than by `sync`, whose `CREATE INDEX` holds the writers of
 * `generations` for the whole build. A database without the column yet gets
 * the index from `sync`, which adds the column.
 */
export const generationReplyPendingIndex = defineMigration({
  name: '2026-12-28-generation-reply-pending-index',
  description:
    'Builds the partial index of completed generations whose reply is pending, without blocking writes.',
  isApplied: async (context) => {
    if (!(await indexable(context))) return true;
    return (await validIndexes({ context, names: [INDEX] })).has(INDEX);
  },
  up: async (context) => {
    if (!(await indexable(context))) return;
    await buildIndexConcurrently({
      context,
      name: INDEX,
      definition: `INDEX ON generations (completed_at)
                     WHERE status = 'completed' AND reply_pending = true`,
    });
  },
});
