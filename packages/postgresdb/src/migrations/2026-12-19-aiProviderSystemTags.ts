import { defineMigration } from '@ttoss/postgresdb';

/**
 * `system_tags` (`jsonb NOT NULL DEFAULT '{}'`) on AI providers. The default
 * fills existing rows and every row the previous release inserts without
 * naming the column, so no row is rewritten.
 */
export const aiProviderSystemTags = defineMigration({
  name: '2026-12-19-ai-provider-system-tags',
  description: "system_tags (jsonb NOT NULL DEFAULT '{}') on ai_providers.",
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'ai_providers' }))) return true;
    return context.columnExists({
      table: 'ai_providers',
      column: 'system_tags',
    });
  },
  up: async (context) => {
    context.say('adding system_tags to ai_providers');
    await context.run({
      sql: "ALTER TABLE ai_providers ADD COLUMN IF NOT EXISTS system_tags jsonb NOT NULL DEFAULT '{}'::jsonb;",
    });
  },
});
