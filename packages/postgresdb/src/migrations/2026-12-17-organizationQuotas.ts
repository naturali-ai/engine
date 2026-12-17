import { defineMigration } from '@ttoss/postgresdb';

/**
 * A quota belongs to a project or to an organization, never both: an
 * organization's quota caps the summed footprint of its projects. Nullable
 * `project_id` keeps the previous release, which only reads and writes project
 * quotas, working.
 */
export const organizationQuotas = defineMigration({
  name: '2026-12-17-organization-quotas',
  description:
    'quotas.organization_id, quotas.project_id nullable, and exactly one of the two set.',
  isApplied: async (context) => {
    if (!(await context.tableExists({ table: 'quotas' }))) return true;
    const [constraint] = await context.select<{ conname: string }>({
      sql: `SELECT conname FROM pg_constraint
             WHERE conname = 'quotas_owner_check'`,
    });
    return constraint !== undefined;
  },
  up: async (context) => {
    context.say('letting a quota belong to an organization');
    // One string: the column, the relaxed project and the owner check land
    // together.
    await context.run({
      sql: [
        `ALTER TABLE quotas ADD COLUMN IF NOT EXISTS organization_id integer
           REFERENCES organizations(id) ON DELETE CASCADE ON UPDATE CASCADE;`,
        'ALTER TABLE quotas ALTER COLUMN project_id DROP NOT NULL;',
        'ALTER TABLE quotas DROP CONSTRAINT IF EXISTS quotas_owner_check;',
        `ALTER TABLE quotas ADD CONSTRAINT quotas_owner_check
           CHECK ((project_id IS NULL) <> (organization_id IS NULL));`,
        `CREATE INDEX IF NOT EXISTS quotas_organization_id_idx
           ON quotas (organization_id);`,
      ].join('\n'),
    });
  },
});
