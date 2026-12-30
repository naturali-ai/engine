import type { Context } from '../Context';

/**
 * The project or organization a key is scoped to; null when the one it names is gone,
 * which leaves the key not live.
 */
export const loadKeyScope = async (args: {
  db: Context['db'];
  row: { projectId: number | null; organizationId: number | null };
}): Promise<{
  project: InstanceType<Context['db']['Project']> | null;
  group: InstanceType<Context['db']['Organization']> | null;
} | null> => {
  const { db, row } = args;
  const [project, group] = await Promise.all([
    row.projectId === null
      ? null
      : db.Project.findOne({ where: { id: row.projectId } }),
    row.organizationId === null
      ? null
      : db.Organization.findOne({ where: { id: row.organizationId } }),
  ]);
  if (
    (row.projectId !== null && !project) ||
    (row.organizationId !== null && !group)
  ) {
    return null;
  }
  return { project, group };
};
