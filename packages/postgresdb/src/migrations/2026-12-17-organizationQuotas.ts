import { defineMigration } from '@ttoss/postgresdb';

/**
 * A quota belongs to a project or to an organization: an organization's quota
 * caps the summed footprint of its projects. Nullable `project_id` keeps the
 * previous release, which only reads and writes project quotas, working.
 */
export const organizationQuotas = defineMigration({
  name: '2026-12-17-organization-quotas',
  description: 'quotas.organization_id, and quotas.project_id nullable.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'quotas' }))) return true;
    const [projectId] = await context.select<{ is_nullable: string }>({
      sql: `SELECT is_nullable FROM information_schema.columns
             WHERE table_schema = current_schema()
               AND table_name = 'quotas' AND column_name = 'project_id'`,
    });
    return (
      projectId?.is_nullable !== 'NO' &&
      (await context.columnExists({
        table: 'quotas',
        column: 'organization_id',
      }))
    );
  },
  up: async (context) => {
    context.say('letting a quota belong to an organization');
    // One string: the column and the relaxed project land together.
    await context.run({
      sql: [
        `ALTER TABLE quotas ADD COLUMN IF NOT EXISTS organization_id integer
           REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE CASCADE;`,
        'ALTER TABLE quotas ALTER COLUMN project_id DROP NOT NULL;',
      ].join('\n'),
    });
  },
});
