import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';
import { db } from 'src/db';
import { DomainError } from 'src/errors';
import { isPlainObject } from 'src/lib/plainObject';
import {
  camelToSnakeKey,
  convertKeys,
} from 'src/lib/resource-inputs/normalizers';

import { servedActsFor } from './actsFor';
import type { Transaction } from './dbTransaction';
import { buildResourceEvent, type NaturaliEngineEvent } from './eventBus';
import { EXPORT_ORDER, streamNdjson, whereAfterCursor } from './ndjsonExport';
import { type Page, type PageBounds, paginatedList } from './pagination';
import type { ActingPrincipalType } from './principals';
import { projectScopeWhere } from './projectScope';
import { makeResourceAccessor } from './resourceAccessor';
import { isPathAliasPattern, srnPatternError, srnPatternRegex } from './srn';
import { bindingRoot, resourceSrn } from './srnNames';
import { timeRangeWhere } from './timeRange';

const log = createDebug('naturali-engine:audit');

/**
 * The webhook event fired once per persisted audit entry, so external systems
 * (e.g. a SIEM) can subscribe to the log instead of polling the list endpoint.
 * Only project-scoped entries emit it — webhooks are project-scoped, so a
 * global entry (`projectId` null) has no possible subscriber.
 */
const AUDIT_ENTRY_CREATED_EVENT = 'audit_entries.created';

export type AuditPrincipalType = ActingPrincipalType;

type AuditEntryRow = InstanceType<(typeof db)['AuditEntry']> & {
  project?: InstanceType<(typeof db)['Project']> | null;
  organization?: InstanceType<(typeof db)['Organization']> | null;
};

const scopeIncludes = () => {
  return [
    { model: db.Project, as: 'project' },
    { model: db.Organization, as: 'organization' },
  ];
};

export const auditEntries = makeResourceAccessor<AuditEntryRow>({
  model: () => {
    return db.AuditEntry;
  },
  includes: scopeIncludes,
  label: 'Audit entry',
});

const servedSource = (instance: AuditEntryRow) => {
  return instance.sourceType && instance.sourceName
    ? { type: instance.sourceType, name: instance.sourceName }
    : null;
};

/**
 * The engine's producers write `detail` camelCase; the conversion is shallow
 * because a nested `contextSnapshot` is a bag the engine does not own. A
 * service-asserted entry's `detail` is its writer's bag, served verbatim.
 */
const servedDetail = (
  instance: AuditEntryRow
): Record<string, unknown> | null => {
  const detail = instance.detail ?? null;
  return isPlainObject(detail) && !instance.sourceType
    ? convertKeys(detail, camelToSnakeKey)
    : detail;
};

/** The public ids of an entry's project or organization, when the caller already holds them. */
type KnownScope = {
  projectPublicId?: string | null;
  organizationPublicId?: string | null;
};

const scopeIds = (instance: AuditEntryRow, known: KnownScope) => {
  return {
    projectId: known.projectPublicId ?? instance.project?.publicId ?? null,
    organizationId:
      known.organizationPublicId ?? instance.organization?.publicId ?? null,
  };
};

const mapAuditEntry = (instance: AuditEntryRow, known: KnownScope = {}) => {
  const { projectId, organizationId } = scopeIds(instance, known);
  return {
    id: instance.publicId,
    srn: resourceSrn({
      type: 'audit',
      id: instance.publicId,
      root: bindingRoot({ projectId, organizationId }),
    }),
    project_id: projectId,
    organization_id: organizationId,
    principal_type: instance.principalType,
    principal_id: instance.principalId,
    acts_for: servedActsFor({
      type: instance.actsForType,
      id: instance.actsForId,
    }),
    on_behalf_of: instance.onBehalfOf ?? null,
    action: instance.action,
    resource_srn: instance.resourceSrn,
    resource_path_srn: instance.resourcePathSrn,
    resource_public_id: instance.resourcePublicId,
    status: instance.status ?? null,
    outcome: instance.outcome,
    intent_id: instance.intentId ?? null,
    request_id: instance.requestId,
    ip: instance.ip,
    user_agent: instance.userAgent,
    source: servedSource(instance),
    detail: servedDetail(instance),
    created_at: instance.createdAt,
  };
};

/**
 * Read auditing is a per-project opt-in, and reads are the high-volume
 * traffic, so the flag is cached per project: a cached `false` skips the read
 * without a lookup. A miss is never a decision: {@link resolveAuditProject}
 * reads the project and refills the cache. Writes invalidate the entry (see
 * {@link invalidateReadAuditCache}); the TTL converges other instances after a
 * flag flip.
 */
const READ_AUDIT_CACHE_TTL_MS = 30_000;

const readAuditCache = new Map<
  string,
  { enabled: boolean; expiresAt: number }
>();

/**
 * The cached read-auditing flag for a project, or `undefined` on a miss/expiry.
 * Synchronous by design — the caller is on the request path.
 */
export const peekReadAuditEnabled = (
  projectPublicId: string
): boolean | undefined => {
  const cached = readAuditCache.get(projectPublicId);
  if (!cached) return undefined;
  if (cached.expiresAt <= Date.now()) {
    readAuditCache.delete(projectPublicId);
    return undefined;
  }
  return cached.enabled;
};

/** Drops the cached flag for a project. Called whenever the project is updated. */
export const invalidateReadAuditCache = (projectPublicId: string): void => {
  readAuditCache.delete(projectPublicId);
};

/**
 * The project an entry belongs to: its internal id and its read-auditing flag.
 * A null or unknown project means the entry is global.
 */
export const resolveAuditProject = async (
  projectPublicId?: string | null
): Promise<{
  id: number;
  publicId: string;
  auditReadsEnabled: boolean;
} | null> => {
  if (!projectPublicId) return null;
  const project = await db.Project.findOne({
    where: { publicId: projectPublicId },
  });
  if (!project) return null;

  const auditReadsEnabled = Boolean(project.auditReadsEnabled);
  readAuditCache.set(projectPublicId, {
    enabled: auditReadsEnabled,
    expiresAt: Date.now() + READ_AUDIT_CACHE_TTL_MS,
  });

  return {
    id: project.id as number,
    publicId: projectPublicId,
    auditReadsEnabled,
  };
};

/**
 * The snake_case projection of an entry, shared by the export stream and the
 * `audit_entries.created` webhook payload, so they and the list/get routes
 * (which return `mapAuditEntry`'s result) expose the same field names.
 */
const toSnakeAuditEntry = (
  entry: ReturnType<typeof mapAuditEntry>
): Record<string, unknown> => {
  return {
    id: entry.id,
    project_id: entry.project_id,
    organization_id: entry.organization_id,
    principal_type: entry.principal_type,
    principal_id: entry.principal_id,
    acts_for: entry.acts_for,
    on_behalf_of: entry.on_behalf_of,
    action: entry.action,
    resource_srn: entry.resource_srn,
    resource_path_srn: entry.resource_path_srn,
    resource_public_id: entry.resource_public_id,
    status: entry.status,
    outcome: entry.outcome,
    intent_id: entry.intent_id,
    request_id: entry.request_id,
    ip: entry.ip,
    user_agent: entry.user_agent,
    source: entry.source,
    detail: entry.detail,
    created_at:
      entry.created_at instanceof Date
        ? entry.created_at.toISOString()
        : entry.created_at,
  };
};

/**
 * The {@link AUDIT_ENTRY_CREATED_EVENT} of a stored entry. Only project-scoped
 * entries have one: webhooks are project-scoped, so a global entry has no
 * possible subscriber.
 */
export const auditEntryCreatedEvent = async (args: {
  entry: InstanceType<(typeof db)['AuditEntry']>;
  projectPublicId: string | null;
  transaction: Transaction;
}): Promise<NaturaliEngineEvent | null> => {
  const { entry, projectPublicId } = args;
  if (entry.projectId === null || !projectPublicId) return null;
  return buildResourceEvent({
    transaction: args.transaction,
    type: AUDIT_ENTRY_CREATED_EVENT,
    projectId: entry.projectId,
    projectPublicId,
    resourceType: 'audit',
    resourceId: entry.publicId,
    // The full entry, so a subscriber never needs a follow-up GET.
    data: toSnakeAuditEntry(mapAuditEntry(entry, { projectPublicId })),
  });
};

/**
 * The rows a `resource_srn` pattern reaches, judged by the grammar's one
 * matcher: on the identity name, or on the path alias for an alias pattern.
 */
const resourcePatternWhere = (pattern: string) => {
  const error = srnPatternError(pattern);
  if (error) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `resource_srn is not a resource pattern: ${error}.`,
      { parameter: 'resource_srn' }
    );
  }
  const column = isPathAliasPattern({ pattern })
    ? 'resourcePathSrn'
    : 'resourceSrn';
  return { [column]: { [Op.regexp]: srnPatternRegex({ pattern }) } };
};

/** What an entry's `outcome` holds: `pending` on an intent. */
export const AUDIT_OUTCOMES = [
  'pending',
  'success',
  'failure',
  'denied',
] as const;

export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

type AuditListFilters = {
  projectIds?: number[];
  /** An organization's own entries, in place of `projectIds`. */
  organizationId?: number;
  action?: string;
  outcomes?: AuditOutcome[];
  principalId?: string;
  resourcePublicId?: string;
  resourceSrn?: string;
  sourceName?: string;
  from?: Date;
  to?: Date;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const buildListWhere = (args: AuditListFilters): Record<string, any> => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const where: Record<string, any> = {};

  if (args.organizationId === undefined) {
    Object.assign(where, projectScopeWhere({ projectIds: args.projectIds }));
  } else {
    where.organizationId = args.organizationId;
  }
  if (args.action) where.action = args.action;
  if (args.outcomes) where.outcome = { [Op.in]: args.outcomes };
  if (args.principalId) where.principalId = args.principalId;
  if (args.resourcePublicId) where.resourcePublicId = args.resourcePublicId;
  if (args.sourceName) where.sourceName = args.sourceName;
  if (args.resourceSrn) {
    Object.assign(where, resourcePatternWhere(args.resourceSrn));
  }
  const createdAt = timeRangeWhere({ from: args.from, to: args.to });
  if (createdAt) where.createdAt = createdAt;

  return where;
};

/** The audit log's page: smaller by default than a list, wider at most. */
export const AUDIT_LOG_BOUNDS: PageBounds = { defaultLimit: 25, maxLimit: 200 };

/**
 * Lists audit entries visible to the caller (scoped to `projectIds`; `undefined`
 * means no project filter — every project, admin only), newest first. Filters
 * are all optional and combine with AND. `resourceSrn` is a resource pattern
 * (`srn:project/<pid>/secret/*` for every secret's rows); every other filter
 * is exact. Export-before-expiry is paging this endpoint into NDJSON.
 */
export const listAuditEntries = async (
  args: AuditListFilters & { limit?: number; cursor?: string }
): Promise<Page<ReturnType<typeof mapAuditEntry>>> => {
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    bounds: AUDIT_LOG_BOUNDS,
    filters: {
      projectIds: args.projectIds,
      organizationId: args.organizationId,
      action: args.action,
      outcomes: args.outcomes,
      principalId: args.principalId,
      resourcePublicId: args.resourcePublicId,
      resourceSrn: args.resourceSrn,
      sourceName: args.sourceName,
      from: args.from,
      to: args.to,
    },
    where: buildListWhere(args),
    order: [['createdAt', 'DESC']],
    model: db.AuditEntry,
    query: ({ where, limit, order }) => {
      return db.AuditEntry.findAll({
        where,
        include: scopeIncludes(),
        order,
        limit,
      });
    },
    map: (row) => {
      return mapAuditEntry(row);
    },
  });
};

/**
 * Streams a project's audit entries as NDJSON, through the one exporter every
 * export uses. Filters mirror {@link listAuditEntries}.
 */
export const streamAuditEntriesNdjson = (
  args: AuditListFilters
): AsyncGenerator<string> => {
  const where = buildListWhere(args);

  return streamNdjson({
    findBatch: ({ after, limit }) => {
      return db.AuditEntry.findAll({
        where: whereAfterCursor({ where, after }),
        include: scopeIncludes(),
        order: EXPORT_ORDER,
        limit,
      });
    },
    map: (row) => {
      return toSnakeAuditEntry(mapAuditEntry(row));
    },
  });
};

/**
 * Fetches one entry by public id, scoped to the projects the caller may access
 * (`projectIds` undefined = no filter, admin only). Throws `RESOURCE_NOT_FOUND`
 * when the entry does not exist or falls outside the caller's scope.
 */
export const getAuditEntry = async (args: {
  id: string;
  projectIds?: number[];
}): Promise<ReturnType<typeof mapAuditEntry>> => {
  return mapAuditEntry(
    await auditEntries.getByPublicId({
      id: args.id,
      projectIds: args.projectIds,
    })
  );
};

/** Where a service writes entries: one project, or an organization's own log. */
export type AuditWriteScope =
  | { project: { id: number; publicId: string } }
  | { organization: { id: number; publicId: string } };

/** The entries `ids` name in one scope, in the order of `ids`. */
export const findScopedAuditEntries = async (args: {
  ids: string[];
  scope: AuditWriteScope;
}): Promise<ReturnType<typeof mapAuditEntry>[]> => {
  const { scope } = args;
  const [where, known] =
    'project' in scope
      ? [
          { projectId: scope.project.id },
          { projectPublicId: scope.project.publicId },
        ]
      : [
          { organizationId: scope.organization.id },
          { organizationPublicId: scope.organization.publicId },
        ];
  const rows = await db.AuditEntry.findAll({
    where: { publicId: args.ids, ...where },
  });
  const byId = new Map(
    rows.map((row) => {
      return [row.publicId, row];
    })
  );
  return args.ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [mapAuditEntry(row, known)] : [];
  });
};

const DEFAULT_RETENTION_DAYS = 365;

/**
 * Resolves the configured retention window (`AUDIT_RETENTION_DAYS`, default
 * 365). A non-numeric or non-positive value falls back to the default.
 */
const getAuditRetentionDays = (): number => {
  const raw = Number(process.env.AUDIT_RETENTION_DAYS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RETENTION_DAYS;
};

/**
 * Deletes every entry older than the retention cutoff. This is the sole delete
 * path for the append-only table — the model rejects single-row deletes, so the
 * sweep uses a bulk `destroy({ where })`. Safe under overlapping ticks and
 * multiple workers: a re-run over an already-pruned range simply deletes zero
 * rows. Returns the number of rows removed.
 */
export const sweepExpiredAuditEntries = async (args?: {
  now?: Date;
}): Promise<number> => {
  const now = args?.now ?? new Date();
  const cutoff = new Date(
    now.getTime() - getAuditRetentionDays() * 24 * 60 * 60 * 1000
  );

  const removed = await db.AuditEntry.destroy({
    where: { createdAt: { [Op.lt]: cutoff } },
  });

  if (removed > 0) {
    log('sweepExpiredAuditEntries: removed=%d cutoff=%s', removed, cutoff);
  }
  return removed;
};
