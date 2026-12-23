import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type { Transaction } from './dbTransaction';
import { type Page, paginatedList } from './pagination';
import { projectScopeWhere } from './projectScope';
import { insertUniqueQuota } from './quotaCreation';
import { type CurrentUsage, loadCurrentUsage } from './quotaCurrentUsage';
import { validateQuotaImmutableFields } from './quotaImmutability';
import { resolveOnUnpriced, validateOnUnpriced } from './quotaPricingPosture';
import { storedSelectors } from './quotaProviderSelector';
import {
  isOneOf,
  QUOTA_MODES,
  type QuotaMetric,
  type QuotaScope,
  validateQuotaLimit,
  validateQuotaMode,
  validateQuotaShape,
} from './quotaShape';
import { quotaSrn } from './quotaSrn';
import {
  makeResourceAccessor,
  type ResourceAccessor,
} from './resourceAccessor';
import { agentReferences, aiProviderReferences } from './resourceReferences';

const log = createDebug('naturali-engine:quotas');

// Fixed-window math lives in `quotaWindows.ts`; re-exported here so the quota
// module's public surface (consumed by the middleware, enforcement, and tests)
// is unchanged.
export type { QuotaWindow } from './quotaWindows';
export {
  QUOTA_WINDOWS,
  retryAfterSeconds,
  windowKeyFor,
  windowResetsAt,
  windowStartsAt,
} from './quotaWindows';
// The immutability rule lives in `quotaImmutability.ts`; re-exported so callers
// reach it through the module's single public surface.
export {
  QUOTA_IMMUTABLE_FIELDS,
  validateQuotaImmutableFields,
} from './quotaImmutability';
// The meter scope lives in `quotaMeterScope.ts`, same arrangement.
export {
  USAGE_METER_TYPES,
  type UsageMeterType,
  validateMeterType,
} from './quotaMeterScope';
// The pricing posture lives in `quotaPricingPosture.ts`, same arrangement.
export {
  QUOTA_ON_UNPRICED,
  type QuotaOnUnpriced,
  resolveOnUnpriced,
  validateOnUnpriced,
} from './quotaPricingPosture';
// The write-shape vocabulary and rules live in `quotaShape.ts`, same
// arrangement.
export {
  QUOTA_MODES,
  type QuotaMetric,
  type QuotaMode,
  type QuotaScope,
  validateQuotaLimit,
  validateQuotaShape,
} from './quotaShape';

export type QuotaInstance = InstanceType<(typeof db)['Quota']>;

// ── Mapping ──────────────────────────────────────────────────────────────

export type { CurrentUsage } from './quotaCurrentUsage';

export const mapQuota = (quota: QuotaInstance, currentUsage: CurrentUsage) => {
  return {
    id: quota.publicId,
    srn: quotaSrn({ quota }),
    // An organization's quota names its organization in `scope_ref`.
    project_id: quota.project?.publicId ?? null,
    scope: quota.scope,
    scope_ref: quota.scopeRef,
    metric: quota.metric,
    window: quota.window,
    limit: Number(quota.limit),
    mode: quota.mode,
    // Null is every meter.
    meter_type: quota.meterType,
    // Null counts every provider.
    provider_system_tags: quota.providerSystemTags ?? null,
    exclude_provider_system_tags: quota.excludeProviderSystemTags ?? null,
    // Resolved for display so a null column reads as the posture it is held
    // to; metrics with no pricing dependency stay null.
    on_unpriced:
      quota.metric === 'cost_usd' ? resolveOnUnpriced(quota.onUnpriced) : null,
    current_usage: currentUsage
      ? {
          window_key: currentUsage.windowKey,
          count: currentUsage.count,
          resets_at: currentUsage.resetsAt,
        }
      : null,
    created_at: quota.createdAt,
    updated_at: quota.updatedAt,
  };
};

const quotaKind = (quota: QuotaInstance) => {
  return { scope: quota.scope, metric: quota.metric };
};

const getQuotaIncludes = () => {
  return [{ model: db.Project, as: 'project', required: false }];
};

/**
 * What a `scope_ref` must name, per entity scope. Keyed by scope so a new entry
 * in `QUOTA_SCOPES` is a type error here until its lookup is declared — a scope
 * can never silently skip the existence check. `project` takes no ref, and
 * `organization` is no project's (`createOrganizationQuota`).
 */
const SCOPE_REF_TARGETS: Record<
  Exclude<QuotaScope, 'project' | 'organization'>,
  { label: string; find: (where: Record<string, unknown>) => Promise<unknown> }
> = {
  api_key: {
    label: 'an API key',
    find: (where) => {
      return db.ApiKey.findOne({ where, attributes: ['id'] });
    },
  },
  agent: {
    label: 'an agent',
    find: (where) => {
      return agentReferences.find({
        id: String(where.publicId),
        projectId: Number(where.projectId),
        reach: 'project',
      });
    },
  },
  actor: {
    label: 'an actor',
    find: (where) => {
      return db.Actor.findOne({ where, attributes: ['id'] });
    },
  },
  ai_provider: {
    label: 'an AI provider',
    find: (where) => {
      return aiProviderReferences.find({
        id: String(where.publicId),
        projectId: Number(where.projectId),
        reach: 'shares',
      });
    },
  },
};

/**
 * Verifies `scopeRef` names an existing api key / agent / actor in the same
 * project. A null/undefined ref (applies to all entities of the scope) is
 * always valid. `project` scope never carries a ref. Throws VALIDATION_FAILED
 * on a mismatch.
 */
const assertScopeRefValid = async (args: {
  projectId: number;
  scope: QuotaScope;
  scopeRef: string | null;
}): Promise<void> => {
  if (args.scope === 'organization') {
    throw new DomainError(
      'VALIDATION_FAILED',
      'scope "organization" is held by no project.'
    );
  }

  if (args.scopeRef == null) {
    if (args.scope === 'ai_provider') {
      throw new DomainError(
        'VALIDATION_FAILED',
        'scope "ai_provider" takes a scope_ref naming the provider.'
      );
    }
    return;
  }

  if (args.scope === 'project') {
    throw new DomainError(
      'VALIDATION_FAILED',
      'scope "project" does not take a scope_ref.'
    );
  }

  const target = SCOPE_REF_TARGETS[args.scope];
  const found = await target.find({
    publicId: args.scopeRef,
    projectId: args.projectId,
  });
  if (!found) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `scope_ref '${args.scopeRef}' does not reference ${target.label} in this project.`
    );
  }
};

// ── CRUD ───────────────────────────────────────────────────────────────────

// The accessor's type is written out rather than inferred: `QuotaInstance` is a
// bare model instance, whose inferred accessor reaches into
// `sequelize-typescript` internals an emitted declaration cannot name (TS2883).
export const quotas: ResourceAccessor<QuotaInstance> =
  makeResourceAccessor<QuotaInstance>({
    model: () => {
      return db.Quota;
    },
    includes: getQuotaIncludes,
    label: 'Quota',
  });

const reloadWithIncludes = async (row: {
  id?: unknown;
}): Promise<QuotaInstance> => {
  return quotas.reload(row);
};

const findQuotaInstance = async (args: {
  projectIds?: number[];
  id: string;
}): Promise<QuotaInstance> => {
  return quotas.getByPublicId({ id: args.id, projectIds: args.projectIds });
};

export const createQuota = async (args: {
  projectId: number;
  scope: string;
  scopeRef?: string | null;
  metric: string;
  window: string;
  limit: unknown;
  mode?: string;
  onUnpriced?: string;
  meterType?: string | null;
  providerSystemTags?: unknown;
  excludeProviderSystemTags?: unknown;
}): Promise<ReturnType<typeof mapQuota>> => {
  const mode = args.mode ?? 'enforce';
  log(
    'createQuota: projectId=%d scope=%s metric=%s window=%s mode=%s',
    args.projectId,
    args.scope,
    args.metric,
    args.window,
    mode
  );

  const shapeError = validateQuotaShape({ ...args, mode });
  if (shapeError) {
    throw new DomainError('VALIDATION_FAILED', shapeError);
  }
  const { providerSystemTags, excludeProviderSystemTags } =
    storedSelectors(args);

  const scopeRef = args.scopeRef ?? null;
  await assertScopeRefValid({
    projectId: args.projectId,
    scope: args.scope as QuotaScope,
    scopeRef,
  });

  // Duplicate = pure redundancy under the all-enforce precedence rule: two
  // caps over the same window measuring different meters or providers are two
  // budgets, not one restated.
  const meterType = args.meterType ?? null;
  const quota = await insertUniqueQuota({
    identity: {
      projectId: args.projectId,
      scope: args.scope,
      scopeRef,
      meterType,
    },
    values: {
      scope: args.scope,
      scopeRef,
      metric: args.metric,
      window: args.window,
      limit: String(Number(args.limit)),
      mode,
      // Stored resolved for cost caps so the posture is legible on the row
      // itself; other metrics have no pricing dependency and stay null.
      onUnpriced:
        args.metric === 'cost_usd' ? resolveOnUnpriced(args.onUnpriced) : null,
      meterType,
      providerSystemTags,
      excludeProviderSystemTags,
    },
    conflictMessage:
      'A quota with the same scope, scope_ref, metric, window, meter_type and provider selector already exists in this project.',
  });

  log('createQuota: created id=%s', quota.publicId);

  const created = await reloadWithIncludes(quota);
  return mapQuota(
    created,
    await loadCurrentUsage({ quota: created, now: new Date() })
  );
};

export const listQuotas = async (args: {
  projectIds?: number[];
  scope?: QuotaScope;
  scopeRef?: string;
  limit?: number;
  cursor?: string;
}): Promise<Page<ReturnType<typeof mapQuota>>> => {
  log('listQuotas: projectIds=%o', args.projectIds);

  const where: Record<string, unknown> = {
    ...projectScopeWhere({ projectIds: args.projectIds }),
    ...(args.scope === undefined ? {} : { scope: args.scope }),
    ...(args.scopeRef === undefined ? {} : { scopeRef: args.scopeRef }),
  };

  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: {
      projectIds: args.projectIds,
      scope: args.scope,
      scopeRef: args.scopeRef,
    },
    where,
    order: [['createdAt', 'DESC']],
    query: ({ where: pageWhere, limit, order }) => {
      return db.Quota.findAll({
        where: pageWhere,
        include: getQuotaIncludes(),
        order,
        limit,
      });
    },
    map: (quota) => {
      return mapQuota(quota as QuotaInstance, null);
    },
  });
};

export const getQuota = async (args: {
  projectIds?: number[];
  id: string;
}): Promise<ReturnType<typeof mapQuota>> => {
  log('getQuota: id=%s', args.id);
  const quota = await findQuotaInstance(args);
  const currentUsage = await loadCurrentUsage({ quota, now: new Date() });
  return mapQuota(quota, currentUsage);
};

/** A quota a write holds, as `GET` answers it with the `usage` just read. */
export const readWrittenQuota = async (args: {
  quota: QuotaInstance;
  usage: Awaited<ReturnType<typeof loadCurrentUsage>>;
  transaction: Transaction | undefined;
}): Promise<ReturnType<typeof mapQuota>> => {
  return mapQuota(
    await quotas.reload(args.quota, { transaction: args.transaction }),
    args.usage
  );
};

export const updateQuota = async (args: {
  projectIds?: number[];
  id: string;
  limit?: unknown;
  mode?: string;
  onUnpriced?: string;
  // Immutable fields are accepted, not dropped, so a caller carrying full
  // desired state is validated here — a differing value is an error. The REST
  // route rejects them earlier via its PATCH allowlist.
  scope?: unknown;
  scopeRef?: unknown;
  metric?: unknown;
  window?: unknown;
  meterType?: unknown;
  providerSystemTags?: unknown;
  excludeProviderSystemTags?: unknown;
}): Promise<ReturnType<typeof mapQuota>> => {
  log('updateQuota: id=%s', args.id);

  const quota = await findQuotaInstance({
    projectIds: args.projectIds,
    id: args.id,
  });

  // Enforced before any field is written, so a rejected update leaves the quota
  // exactly as it was rather than applying `limit`/`mode` piecemeal.
  const immutableError = validateQuotaImmutableFields({
    next: {
      scope: args.scope,
      scopeRef: args.scopeRef,
      metric: args.metric,
      window: args.window,
      meterType: args.meterType,
      providerSystemTags: args.providerSystemTags,
      excludeProviderSystemTags: args.excludeProviderSystemTags,
    },
    current: {
      scope: quota.scope,
      scopeRef: quota.scopeRef,
      metric: quota.metric,
      window: quota.window,
      meterType: quota.meterType,
      providerSystemTags: quota.providerSystemTags,
      excludeProviderSystemTags: quota.excludeProviderSystemTags,
    },
  });
  if (immutableError) {
    log('updateQuota: rejected immutable change id=%s', args.id);
    throw new DomainError('VALIDATION_FAILED', immutableError);
  }

  const updates: Record<string, unknown> = {};

  if (args.limit !== undefined) {
    const limitError = validateQuotaLimit({
      metric: quota.metric as QuotaMetric,
      limit: args.limit,
    });
    if (limitError) {
      throw new DomainError('VALIDATION_FAILED', limitError);
    }
    const nextLimit = String(Number(args.limit));
    // The fire guard is keyed to the window alone, so a breach already fired
    // would silence breaches of the *new* limit for the rest of it — and
    // raising a breached cap is the core tuning loop, over windows that stay
    // open for weeks. A changed limit makes any later breach a distinct event.
    // `lastFiredAt` is left alone: it records when the quota genuinely fired.
    if (nextLimit !== String(Number(quota.limit))) {
      updates.firedWindowKey = null;
    }
    updates.limit = nextLimit;
  }

  if (args.mode !== undefined) {
    const modeError = isOneOf(QUOTA_MODES, args.mode)
      ? validateQuotaMode({ ...quotaKind(quota), mode: args.mode })
      : `mode must be one of ${QUOTA_MODES.join(' / ')}.`;
    if (modeError) throw new DomainError('VALIDATION_FAILED', modeError);
    updates.mode = args.mode;
  }

  if (args.onUnpriced !== undefined) {
    const onUnpricedError = validateOnUnpriced({
      metric: quota.metric as QuotaMetric,
      onUnpriced: args.onUnpriced,
    });
    if (onUnpricedError) {
      throw new DomainError('VALIDATION_FAILED', onUnpricedError);
    }
    updates.onUnpriced = args.onUnpriced;
  }

  await quota.update(updates);

  const currentUsage = await loadCurrentUsage({ quota, now: new Date() });
  return mapQuota(quota, currentUsage);
};

export const deleteQuota = async (args: {
  projectIds?: number[];
  id: string;
}): Promise<void> => {
  log('deleteQuota: id=%s', args.id);

  const quota = await findQuotaInstance({
    projectIds: args.projectIds,
    id: args.id,
  });

  // Counters are owned by the quota; drop them before the parent so no orphan
  // rows are left behind.
  await db.QuotaWindowCounter.destroy({
    where: { quotaId: (quota as unknown as { id: number }).id },
  });

  await quota.destroy();
};
