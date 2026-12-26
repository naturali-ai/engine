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

/** A plain row, not an instance: every request reads it. */
const readProject = async (publicId: string): Promise<ProjectRow | null> => {
  const row: unknown = await db.Project.findOne({
    where: { publicId },
    attributes: ['id', 'agentPolicyIds', 'actorPolicyIds'],
    include: [
      {
        model: db.Organization,
        as: 'organization',
        attributes: ORGANIZATION_ATTRIBUTES,
      },
    ],
    raw: true,
  });
  if (typeof row !== 'object' || row === null) return null;
  const columns = row as Record<string, unknown>;
  const groupId = columns['organization.id'];
  const groupPublicId = columns['organization.publicId'];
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
            policyIds: stringsAt(columns, 'organization.policyIds'),
            controlPolicyIds: stringsAt(
              columns,
              'organization.controlPolicyIds'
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
  read.catch(() => {
    rows.projects.delete(publicId);
  });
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
