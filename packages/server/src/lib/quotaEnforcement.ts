import { Op } from '@ttoss/postgresdb';

import { db } from '../db';
import type { CallSubject } from './callSubject';
import {
  type PricingCoverage,
  pricingCoverage,
  type UnpricedRow,
} from './costEnforceability';
import type { WindowedQuotaBreach } from './quotaBreach';
import { fireQuotaExceeded, reportUnpricedCostQuota } from './quotaEvents';
import { resolveOnUnpriced } from './quotaPricingPosture';
import { countedProviderIds, targetsProviders } from './quotaProviderSelector';
import { evaluateRunQuotas } from './quotaRuns';
import { scopeRank, spendQuotaMatches } from './quotaScopeMatch';
import { countsEachProject } from './quotaShape';
import {
  type QuotaWindow,
  retryAfterSeconds,
  windowKeyFor,
  windowResetsAt,
  windowStartsAt,
} from './quotaWindows';

export type { UnpricedRow };
// The breach vocabulary and its response body live in `quotaBreach.ts`;
// re-exported here so every enforcement point keeps reaching them through the
// module it already imports.
export {
  type QuotaBreach,
  quotaBreachError,
  type QuotaBreachReason,
  type WindowedQuotaBreach,
} from './quotaBreach';

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

/** The events one quota evaluation is about: its projects, a window, and its scope narrowing. */
type WindowScope = {
  spendProjectIds: number[];
  agentId: number | null;
  actorId: number | null;
  actorGroupId: string | null;
  /** The meter a `cost_usd` cap answers for; null is every meter. */
  meterType: string | null;
  windowStart: Date;
};

const windowScopeWhere = (
  args: WindowScope
): Record<string | symbol, unknown> => {
  const where: Record<string | symbol, unknown> = {
    projectId: args.spendProjectIds,
    createdAt: { [Op.gte]: args.windowStart },
  };
  if (args.agentId != null) where.agentId = args.agentId;
  if (args.actorId != null) where.actorId = args.actorId;
  if (args.actorGroupId != null) where.actorGroupPublicId = args.actorGroupId;
  if (args.meterType != null) where.meterType = args.meterType;
  return where;
};

/**
 * Atomically increments (upserting on first hit) the counter for one
 * `(quota, window)` and returns the new count. A single statement is both the
 * increment and the check — no read-then-write race. Correct across replicas
 * because the composite primary key serializes conflicting upserts in Postgres.
 */
const incrementCounter = async (args: {
  quotaId: number;
  windowKey: string;
  /** Set when the quota counts each project apart: whose count this is. */
  projectId: number | null;
  now: Date;
}): Promise<number> => {
  const owner = args.projectId === null ? '' : `${args.projectId}:`;
  const counterKey = `${owner}${args.windowKey}`;
  // Postgres `sequelize.query` returns `[rows, metadata]`; the RETURNING clause
  // puts the new count in `rows`.
  const [rows] = await db.sequelize.query(
    `INSERT INTO "quota_window_counters" ("quota_id", "window_key", "count", "updated_at")
     VALUES (:quotaId, :windowKey, 1, :now)
     ON CONFLICT ("quota_id", "window_key")
     DO UPDATE SET "count" = "quota_window_counters"."count" + 1, "updated_at" = :now
     RETURNING "count"`,
    {
      replacements: {
        quotaId: args.quotaId,
        windowKey: counterKey,
        now: args.now,
      },
    }
  );

  // The upsert always returns exactly one row (the inserted or updated
  // counter), so `rows[0]` is guaranteed present.
  const returned = rows as Array<{ count: string | number }>;
  const count = Number(returned[0].count);

  // On the first hit of a new window, opportunistically garbage-collect this
  // quota's expired windows, only this project's when each counts apart — fixed
  // windows never count a stale key again.
  if (count === 1) {
    await db.sequelize.query(
      `DELETE FROM "quota_window_counters"
       WHERE "quota_id" = :quotaId AND "window_key" <> :windowKey
         AND "window_key" LIKE :owned`,
      {
        replacements: {
          quotaId: args.quotaId,
          windowKey: counterKey,
          owned: `${owner}%`,
        },
      }
    );
  }

  return count;
};

// Builds the QuotaBreach attribution record for a breached windowed quota.
const buildBreach = (args: {
  quota: QuotaInstance;
  window: QuotaWindow;
  now: Date;
  reason: WindowedQuotaBreach['reason'];
  unpricedRows?: UnpricedRow[];
}): WindowedQuotaBreach => {
  const resetsAt = windowResetsAt({ window: args.window, now: args.now });
  return {
    quotaId: args.quota.publicId,
    scope: args.quota.scope,
    scopeRef: args.quota.scopeRef,
    metric: args.quota.metric,
    window: args.quota.window,
    limit: Number(args.quota.limit),
    resetsAt,
    retryAfter: retryAfterSeconds({ resetsAt, now: args.now }),
    reason: args.reason,
    ...(args.unpricedRows ? { unpricedRows: args.unpricedRows } : {}),
  };
};

// Increments one request quota's window counter, fires `quotas.exceeded` on the
// first breach per window (both modes), and returns the breach only when it is
// an `enforce` quota (so a `monitor` breach fires the webhook but never blocks).
const evaluateRequestQuota = async (args: {
  quota: QuotaInstance;
  projectId: number;
  now: Date;
}): Promise<WindowedQuotaBreach | null> => {
  const { quota, now } = args;
  const window = quota.window as QuotaWindow;
  const windowKey = windowKeyFor({ window, now });
  const eachProject = countsEachProject(quota);
  const count = await incrementCounter({
    quotaId: (quota as unknown as { id: number }).id,
    windowKey,
    projectId: eachProject ? args.projectId : null,
    now,
  });

  const limit = Number(quota.limit);
  if (count <= limit) return null;
  // The count is atomic, so one request alone is the project's first past it.
  if (eachProject && count !== limit + 1) return null;

  await fireQuotaExceeded({
    quota,
    projectId: args.projectId,
    windowKey,
    observedValue: count,
    now,
  });
  return quota.mode === 'enforce'
    ? buildBreach({ quota, window, now, reason: 'limit_exceeded' })
    : null;
};

/**
 * The most specific breach answers: a project's before its organization's,
 * and among a project's, the narrowest scope.
 */
export const firstBreach = (
  breaches: WindowedQuotaBreach[]
): WindowedQuotaBreach | null => {
  if (breaches.length === 0) return null;
  return [...breaches].sort((a, b) => {
    return scopeRank(b.scope) - scopeRank(a.scope);
  })[0];
};

/**
 * Every request reaching the middleware increments the counter of every
 * matching quota, including requests that will be rejected. Both modes are
 * evaluated: a breach fires the `quotas.exceeded` webhook once per window
 * either way, but only `enforce` breaches are returned (and block with 429).
 * Returns the most specific `enforce` breach, or `null`.
 *
 * Matching (`requests` metric): a `project`-scope quota applies to every key in
 * the project; an `api_key`-scope quota to all keys (null ref) or the one named;
 * the organization's quota to every request of each of its projects.
 *
 * `apiKeyPublicId: null` admits work that arrived on no API key — an event
 * trigger the bus starts in-process. No `api_key`-scope quota matches then: it
 * is a cap on *a credential*, and counting a keyless admission against it would
 * charge every key for traffic none of them sent.
 *
 * `organizationOnly` measures a request no project quota counts: an actor
 * token's.
 */
export const evaluateRequestQuotas = async (args: {
  subject: CallSubject;
  organizationOnly?: boolean;
}): Promise<WindowedQuotaBreach | null> => {
  const now = new Date();
  const { projectId, apiKeyPublicId } = args.subject;

  // Every counted request makes this read: one for both owners, with `=` and
  // not `IN`, which would scan the table instead of its owner indexes.
  const { sequelize } = db;
  const organizationOfProject = sequelize.literal(
    `(SELECT "organization_id" FROM "projects" WHERE "id" = ${sequelize.escape(projectId)})`
  );
  const quotas = (await db.Quota.findAll({
    where: {
      metric: 'requests',
      [Op.or]: [
        { projectId },
        { organizationId: { [Op.eq]: organizationOfProject } },
      ],
    },
  })) as QuotaInstance[];

  const matching = quotas.filter((quota) => {
    if (countsEachProject(quota)) return true;
    if (args.organizationOnly) return false;
    if (quota.scope === 'project') return quota.scopeRef == null;
    if (quota.scope === 'api_key') {
      if (apiKeyPublicId === null) return false;
      return quota.scopeRef == null || quota.scopeRef === apiKeyPublicId;
    }
    return false; // agent scope never matches the requests metric
  });

  const breaches: WindowedQuotaBreach[] = [];
  for (const quota of matching) {
    const breach = await evaluateRequestQuota({ quota, projectId, now });
    if (breach) breaches.push(breach);
  }

  return firstBreach(breaches);
};

// ── Token / cost pre-generation check (Phase 2) ──────────────────────────────

// Tokens are measured in this unit; a `tokens` quota sums the billable
// token-unit component quantities (uncached input + output + cached), excluding
// the non-billable `reasoning_tokens` detail so it is never double counted.
const TOKEN_UNIT = 'token';

/**
 * Metered events a window must hold — all of them unpriced — before a `block`
 * posture refuses. One or two all-unpriced events at the start of a window are
 * indistinguishable from ordering noise in a mostly-priced project; three in a
 * row with nothing priced is a blackout. The `quota_unpriced` exception is not
 * gated on this, so the triage item always precedes the refusal.
 */
export const UNPRICED_BLACKOUT_MIN_EVENTS = 3;

/**
 * The outcome of aggregating one window. `total` is the value compared to the
 * limit; `coverage` is meaningful only for `cost_usd` and says how much of the
 * window's AI usage the total actually accounts for — a `blackedOut` window
 * cannot be enforced at all, a partly-priced one is enforced on a figure that
 * understates real spend.
 */
type WindowAggregate = {
  total: number;
  coverage: PricingCoverage;
};

// A window with no pricing dependency to report: the `tokens` metric, whose
// quantities are always recorded.
const FULLY_MEASURED: PricingCoverage = {
  meteredEventCount: 0,
  unpricedEventCount: 0,
  hasUnpricedUsage: false,
  blackedOut: false,
  unpricedRows: [],
};

/**
 * Sums a `tokens` / `cost_usd` metric over the current fixed window from
 * `UsageEvent` (and its component rows for tokens). Optionally scoped to one
 * agent. Aggregating the meter at check time — rather than keeping a separate
 * counter — is what keeps quotas and metering from ever disagreeing.
 */
const aggregateGenerationMetric = async (
  args: WindowScope & { quota: QuotaInstance }
): Promise<WindowAggregate> => {
  const where = windowScopeWhere(args);

  if (args.quota.metric === 'cost_usd') {
    // The components ride along on the one read: `costEnforceability` reads the
    // pricing gap per component, and a second query for them could select a
    // different set of rows than the total was summed from.
    const read = await db.UsageEvent.findAll({
      where,
      attributes: [
        'costUsd',
        'meterType',
        'source',
        'provider',
        'model',
        'aiProviderId',
      ],
      include: [
        {
          model: db.UsageComponent,
          as: 'components',
          attributes: ['component', 'quantity', 'billable', 'costUsd'],
        },
      ],
    });
    const counted = await countedProviderIds({
      quota: args.quota,
      aiProviderIds: read.map((event) => {
        return event.aiProviderId;
      }),
    });
    const events = read.filter((event) => {
      return counted.has(event.aiProviderId);
    });
    return {
      // Every priced meter the quota's scope admits is real spend and belongs
      // under the cap — platform included, unless the quota named one meter.
      total: events.reduce((sum, event) => {
        return event.costUsd == null ? sum : sum + Number(event.costUsd);
      }, 0),
      // Read from the same rows the total summed, so a quota scoped to a
      // platform meter reports no coverage at all rather than a verdict on AI
      // usage it does not measure: `countsTowardPricingVerdict` keeps those
      // events out in both directions, and an empty set is not a blackout.
      coverage: pricingCoverage(events),
    };
  }

  const events = await db.UsageEvent.findAll({
    where,
    attributes: ['id'],
    include: [
      {
        model: db.UsageComponent,
        as: 'components',
        attributes: ['quantity', 'unit', 'billable'],
      },
    ],
  });
  return {
    total: events.reduce((sum, event) => {
      const components = event.components ?? [];
      return (
        sum +
        components.reduce((componentSum, component) => {
          const counts = component.unit === TOKEN_UNIT && component.billable;
          return componentSum + (counts ? Number(component.quantity) : 0);
        }, 0)
      );
    }, 0),
    coverage: FULLY_MEASURED,
  };
};

/**
 * What an `enforce` cost cap does over a window it cannot measure at all.
 *
 * Refusing is the point: a cap that cannot measure the spend it caps must not
 * wave it through, which is the fail-open the cap exists to prevent. But a
 * fresh window's first event landing on the one unpriced model of a
 * mostly-priced project must not stop it at every window boundary, so the
 * refusal waits for a real blackout while the triage item files from the first
 * event — an operator sees the dead cap before a caller is stopped by it.
 *
 * Only a **blackout** reaches here. A partly-priced window is reported and then
 * enforced on its priced total: refusing on a ratio makes a cost cap
 * unrecoverable, since the refusal blocks the very generation that would land
 * the first priced event.
 *
 * `on_unpriced: "allow"` is the operator's opt-out, recorded on the quota
 * itself; `monitor` observes and never blocks, here as everywhere.
 */
const blackoutBreach = (args: {
  quota: QuotaInstance;
  window: QuotaWindow;
  now: Date;
  coverage: PricingCoverage;
}): WindowedQuotaBreach | null => {
  const { quota } = args;
  const refuses =
    quota.mode === 'enforce' &&
    resolveOnUnpriced(quota.onUnpriced) === 'block' &&
    args.coverage.unpricedEventCount >= UNPRICED_BLACKOUT_MIN_EVENTS;
  if (!refuses) return null;
  return buildBreach({
    quota,
    window: args.window,
    now: args.now,
    reason: 'unpriced_usage',
    unpricedRows: args.coverage.unpricedRows,
  });
};

/** The projects a quota sums: its organization's, or the one it is in. */
const quotaProjectIds = async (args: {
  quota: QuotaInstance;
  projectId: number | null;
}): Promise<number[]> => {
  const { organizationId } = args.quota;
  if (organizationId === null) {
    return args.projectId === null ? [] : [args.projectId];
  }
  const projects = await db.Project.findAll({
    where: { organizationId },
    attributes: ['id'],
  });
  return projects.map((project) => {
    return project.id as number;
  });
};

/**
 * What a `tokens` / `cost_usd` quota compares to its limit this window: the
 * check and the quota's `current_usage` both read it. `agentInternalId`,
 * `actorInternalId` and `actorGroupId` narrow it where the quota's scope does.
 */
export const quotaWindowAggregate = async (args: {
  quota: QuotaInstance;
  projectId: number | null;
  agentInternalId: number | null;
  actorInternalId: number | null;
  /** Public id: usage names its group by that alone. */
  actorGroupId: string | null;
  now: Date;
}): Promise<WindowAggregate> => {
  const { quota } = args;
  const window = quota.window as QuotaWindow;
  const scopeToAgent = quota.scope === 'agent' && quota.scopeRef != null;
  // Actor scope always narrows to the generation's own actor, ref'd or not:
  // a null-ref actor quota is one budget *per* actor, not one shared budget
  // (see `evaluateGenerationQuotas`).
  const scopeToActor = quota.scope === 'actor';
  // The same holds of a group: a null ref is one budget per group.
  const scopeToGroup = quota.scope === 'actor_group';
  return aggregateGenerationMetric({
    quota,
    spendProjectIds: await quotaProjectIds(args),
    agentId: scopeToAgent ? args.agentInternalId : null,
    actorId: scopeToActor ? args.actorInternalId : null,
    actorGroupId: scopeToGroup ? args.actorGroupId : null,
    meterType: quota.meterType,
    windowStart: windowStartsAt({ window, now: args.now }),
  });
};

// Fires `quotas.exceeded` once per window in both modes, but returns the breach
// only for `enforce` — a `monitor` breach webhooks without blocking.
export const evaluateGenerationQuota = async (args: {
  quota: QuotaInstance;
  agentInternalId: number | null;
  actorInternalId: number | null;
  /** Public id: usage names its group by that alone. */
  actorGroupId: string | null;
  /** The project whose work is being admitted, where a breach is recorded. */
  projectId: number;
  now: Date;
}): Promise<WindowedQuotaBreach | null> => {
  const { quota, now } = args;
  const window = quota.window as QuotaWindow;
  const { total, coverage } = await quotaWindowAggregate(args);

  // The triage item files from the first unpriced row, whatever else the window
  // priced: a cap enforced on part of its window is not measuring what it caps,
  // and nothing else reports that. It is the whole of the answer for a
  // partly-priced window — the refusal below is a blackout's alone.
  if (coverage.hasUnpricedUsage) {
    await reportUnpricedCostQuota({
      quota,
      coverage,
      projectId: args.projectId,
    });
  }

  // A cost cap over an entirely unpriced window aggregates to 0, so the limit
  // comparison below can never fire however much was actually spent. Below the
  // blackout threshold the aggregate is 0 by construction, so falling through
  // would pass anyway — returning here just says so explicitly.
  if (coverage.blackedOut) {
    return blackoutBreach({ quota, window, now, coverage });
  }

  if (total < Number(quota.limit)) return null;

  await fireQuotaExceeded({
    quota,
    projectId: args.projectId,
    windowKey: windowKeyFor({ window, now }),
    observedValue: total,
    now,
  });
  return quota.mode === 'enforce'
    ? {
        ...buildBreach({ quota, window, now, reason: 'limit_exceeded' }),
        used: total,
      }
    : null;
};

export const evaluateSpendQuotas = async (args: {
  subject: CallSubject;
}): Promise<WindowedQuotaBreach | null> => {
  const now = new Date();
  const { projectId, agent, actor, actorGroupPublicId } = args.subject;

  const project = await db.Project.findByPk(projectId, {
    attributes: ['organizationId'],
  });
  const owners: Array<Record<string, number>> = [{ projectId }];
  if (project?.organizationId != null) {
    owners.push({ organizationId: project.organizationId });
  }
  const quotas = (await db.Quota.findAll({
    where: { metric: ['tokens', 'cost_usd'], [Op.or]: owners },
  })) as QuotaInstance[];

  // A quota counting only some providers is asked where the model call names
  // its providers (`evaluateProviderSpendQuotas`).
  const matching = quotas.filter((quota) => {
    if (targetsProviders(quota)) return false;
    return spendQuotaMatches({ quota, subject: args.subject });
  });

  const breaches: WindowedQuotaBreach[] = [];
  for (const quota of matching) {
    const breach = await evaluateGenerationQuota({
      quota,
      agentInternalId: agent?.id ?? null,
      actorInternalId: actor?.id ?? null,
      actorGroupId: actorGroupPublicId,
      projectId,
      now,
    });
    if (breach) breaches.push(breach);
  }

  return firstBreach(breaches);
};

/**
 * The pre-generation check: the project's and organization's `runs` quotas
 * (`quotaRuns.ts`), then the current window aggregate for every
 * matching `tokens`/`cost_usd` quota against its limit. A breach fires the
 * `quotas.exceeded` webhook once per window regardless of mode, but only
 * `enforce` breaches block the new generation with `QUOTA_EXCEEDED`. In-flight
 * generations are never inspected — their tokens are already spent — so a
 * budget may overshoot by at most one generation.
 *
 * Matching: a `project`-scope quota aggregates the whole project; an `agent`
 * scope aggregates that agent, or the whole project with a null ref.
 * `api_key`-scope token/cost quotas are rejected at create time and skipped
 * defensively here, since usage events carry no api-key attribution.
 *
 * **Actor scope.** The end user is the subject's actor
 * (`resolveGenerationSubject`). A generation with no end user
 * matches no actor quota; cap that traffic with a `project` quota.
 *
 * A null `scope_ref` here means **one budget per actor**, not "the whole
 * project" as it does for `agent` scope: a project-wide aggregate is already
 * what a `project` quota expresses, so pooling all actors would make the
 * combination a duplicate with a misleading name.
 *
 * **Actor group scope.** The same, over the group the call acts in: every
 * member's usage there counts, and no usage made outside a group does.
 */
export const evaluateGenerationQuotas = async (args: {
  subject: CallSubject;
}): Promise<WindowedQuotaBreach | null> => {
  const runsBreach = await evaluateRunQuotas(args);
  if (runsBreach) return runsBreach;

  return evaluateSpendQuotas(args);
};
