import { AsyncLocalStorage } from 'node:async_hooks';

import createDebug from 'debug';

import { db } from '../db';

const log = createDebug('naturali-engine:requestRows');

/** An organization as authorization reads it: where it caps, and with what. */
export type OrganizationRow = {
  id: number;
  publicId: string;
  policyIds: string[];
  controlPolicyIds: string[];
};

/**
 * A project as authorization reads it: its id, the policies capping its
 * agents and actors, and the organization it is in.
 */
export type ProjectRow = {
  id: number;
  publicId: string;
  agentPolicyIds: unknown;
  actorPolicyIds: unknown;
  organization: OrganizationRow | null;
};

type Rows = {
  open: boolean;
  projects: Map<string, Promise<ProjectRow | null>>;
};

const requestRows = new AsyncLocalStorage<Rows>();

/**
 * Runs a request with a row store of its own. Rows are read once while the
 * request runs and never after it settles, so a revocation takes effect on the
 * next request and work the request leaves running reads them live.
 */
export const runWithRequestRows = async <T>(
  fn: () => Promise<T>
): Promise<T> => {
  const rows: Rows = { open: true, projects: new Map() };
  try {
    return await requestRows.run(rows, fn);
  } finally {
    rows.open = false;
  }
};

const ORGANIZATION_ATTRIBUTES = [
  'id',
  'publicId',
  'policyIds',
  'controlPolicyIds',
];

const organizationRowOf = (
  group: InstanceType<(typeof db)['Organization']>
): OrganizationRow => {
  return {
    id: group.id as number,
    publicId: group.publicId as string,
    policyIds: group.policyIds,
    controlPolicyIds: group.controlPolicyIds,
  };
};

const stringsAt = (columns: Record<string, unknown>, column: string) => {
  const value = columns[column];
  return Array.isArray(value)
    ? value.filter((id): id is string => {
        return typeof id === 'string';
      })
    : [];
};

/**
 * Plain SQL, not the model: every request reads it, and building the query
 * and its join through the model costs four times the read.
 */
const readProject = async (publicId: string): Promise<ProjectRow | null> => {
  const [rows] = await db.sequelize.query(
    `SELECT p."id", p."agent_policy_ids" AS "agentPolicyIds",
            p."actor_policy_ids" AS "actorPolicyIds",
            o."id" AS "organizationId",
            o."public_id" AS "organizationPublicId",
            o."policy_ids" AS "organizationPolicyIds",
            o."control_policy_ids" AS "organizationControlPolicyIds"
       FROM "projects" p
       LEFT JOIN "organizations" o ON o."id" = p."organization_id"
      WHERE p."public_id" = $publicId
      LIMIT 1`,
    { bind: { publicId } }
  );
  const row: unknown = rows[0];
  if (typeof row !== 'object' || row === null) return null;
  const columns = row as Record<string, unknown>;
  const groupId = columns.organizationId;
  const groupPublicId = columns.organizationPublicId;
  return {
    id: Number(columns.id),
    publicId,
    agentPolicyIds: columns.agentPolicyIds,
    actorPolicyIds: columns.actorPolicyIds,
    organization:
      typeof groupId === 'number' && typeof groupPublicId === 'string'
        ? {
            id: groupId,
            publicId: groupPublicId,
            policyIds: stringsAt(columns, 'organizationPolicyIds'),
            controlPolicyIds: stringsAt(
              columns,
              'organizationControlPolicyIds'
            ),
          }
        : null,
  };
};

/**
 * A project and its organization, read once per request: every check, link
 * and attribution of the request reads this one row.
 */
export const findRequestProject = (
  publicId: string
): Promise<ProjectRow | null> => {
  const rows = requestRows.getStore();
  if (!rows?.open) return readProject(publicId);
  const held = rows.projects.get(publicId);
  if (held) return held;
  log('findRequestProject: reading project=%s', publicId);
  const read = readProject(publicId);
  rows.projects.set(publicId, read);
  return read;
};

/** An organization by its public id, with what caps it. */
export const findOrganizationRow = async (
  publicId: string
): Promise<OrganizationRow | null> => {
  const group = await db.Organization.findOne({
    where: { publicId },
    attributes: ORGANIZATION_ATTRIBUTES,
  });
  return group ? organizationRowOf(group) : null;
};
