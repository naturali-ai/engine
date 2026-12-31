import { defineMigration, type MigrationContext } from '@ttoss/postgresdb';

import { buildIndexConcurrently, validIndexes } from './indexBuild';
import { runGivingWay } from './lockWait';

/** The model's index; `sync` finds it by name and adds none. */
const INDEX = 'channel_deliveries_provider_message_ids_gin_idx';

const indexable = (context: MigrationContext) => {
  return context.tableExists({ table: 'channel_deliveries' });
};

/**
 * The column and its index, added here rather than by `sync`, whose
 * `CREATE INDEX` holds the writers of `channel_deliveries` for a pass over its
 * rows.
 */
export const channelDeliveryProviderMessageIds = defineMigration({
  name: '2026-12-31-channel-delivery-provider-message-ids',
  description:
    'Adds channel_deliveries.provider_message_ids and its GIN index, without blocking writes.',
  isApplied: async (context) => {
    if (!(await indexable(context))) return true;
    return (await validIndexes({ context, names: [INDEX] })).has(INDEX);
  },
  up: async (context) => {
    if (!(await indexable(context))) return;
    await runGivingWay({
      context,
      sql: `ALTER TABLE channel_deliveries ADD COLUMN IF NOT EXISTS
              provider_message_ids VARCHAR(255)[] NOT NULL DEFAULT '{}'`,
    });
    await buildIndexConcurrently({
      context,
      name: INDEX,
      definition:
        'INDEX ON channel_deliveries USING gin (provider_message_ids)',
    });
  },
});
