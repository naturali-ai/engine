/**
 * The `storage_bytes` stock cap: what bounds how much a project, or every
 * project of an organization together, may store.
 *
 * A stock in a flow engine shares almost none of the windowed machinery. There
 * is no `quota_window_counters` row to increment, no window key, no
 * `resets_at`, and no `Retry-After` — the aggregate *is* the footprint, and
 * only deleting content clears a breach. What is shared is the two things a
 * caller and an operator read: `quotaBreachError` builds the response body, and
 * `fireQuotaExceeded` fires the one `quotas.exceeded` webhook (plus, in
 * `monitor` mode, the audit entry that is the whole point of a dry run).
 *
 * **Where the cap acts, and what it deliberately does not reach.** The guard
 * sits on the caller-facing corpus writes — file upload and create, document
 * create, document ingest and re-ingest, memory create — and on nothing
 * that a generation drives from the inside. Every conversation message is a
 * `Document` with its own chunks and embeddings, and the `write_memory` tool
 * writes memories mid-turn: a refusal there would leave a turn half persisted,
 * which is the one thing the enforcement points above are chosen to avoid. A
 * memory rule's firing *is* checked, because it runs after the turn has
 * completed and has nothing in flight to leave half done. So the cap bounds the
 * ingest surface a tenant drives deliberately, and `monitor`-mode data is what
 * should settle whether that is enough.
 */

import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type { CallSubject } from './callSubject';
import { loggableError } from './loggableError';
import { type QuotaBreach, quotaBreachError } from './quotaBreach';
import { fireQuotaExceeded } from './quotaEvents';
import {
  lastSnapshotStoredBytes,
  organizationSnapshotStoredBytes,
} from './usageStorage';

const log = createDebug('naturali-engine:quotas');

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

/**
 * The measurement a verdict was read from, as a `fireQuotaExceeded` key. A
 * stock has no window, so the UTC day of the snapshot stands in: the webhook
 * and the monitor-mode audit entry then re-fire once per fresh measurement
 * while a project stays over, rather than once ever (a `'current'` key would
 * never change, so a project that breached, deleted, and breached again would
 * be silent the second time).
 */
const measurementKey = (measuredAt: Date): string => {
  return measuredAt.toISOString().slice(0, 10);
};

/**
 * What one cap is compared against: the last snapshot plus this request's own
 * delta. A project the sweep has never metered contributes nothing measurable,
 * so the delta stands alone — which still refuses a single upload larger than
 * the whole cap.
 */
const measuredFootprint = async (args: {
  projectId: number;
  addedBytes: number;
}): Promise<{ currentBytes: number; measuredAt: Date }> => {
  const snapshot = await lastSnapshotStoredBytes({
    projectId: args.projectId,
  });
  log(
    'measuredFootprint: project=%d snapshotBytes=%d addedBytes=%d',
    args.projectId,
    snapshot?.bytes ?? 0,
    args.addedBytes
  );
  return {
    currentBytes: (snapshot?.bytes ?? 0) + args.addedBytes,
    measuredAt: snapshot?.measuredAt ?? new Date(),
  };
};

// A project's quota fires `quotas.exceeded` once per measurement in both
// modes and returns the breach only for `enforce`. An organization's quota has
// no project to fire in and is always `enforce` (`validateQuotaMode`).
const evaluateStorageQuota = async (args: {
  quota: QuotaInstance;
  currentBytes: number;
  measuredAt: Date;
  now: Date;
}): Promise<QuotaBreach | null> => {
  const { quota, currentBytes } = args;
  const limit = Number(quota.limit);

  // The delta is included, so what is refused is the write that would take the
  // footprint past the cap — a write landing exactly on it is admitted, as
  // `requests` admits the request that reaches its limit.
  if (currentBytes <= limit) return null;

  if (quota.projectId !== null) {
    await fireQuotaExceeded({
      quota,
      projectId: quota.projectId,
      windowKey: measurementKey(args.measuredAt),
      observedValue: currentBytes,
      now: args.now,
    });
  }

  if (quota.mode !== 'enforce') return null;

  return {
    quotaId: quota.publicId,
    scope: quota.scope,
    scopeRef: quota.scopeRef,
    metric: quota.metric,
    window: quota.window,
    limit,
    reason: 'storage_exceeded',
    currentBytes,
  };
};

const firstBreach = async (args: {
  quotas: QuotaInstance[];
  currentBytes: number;
  measuredAt: Date;
}): Promise<QuotaBreach | null> => {
  const now = new Date();
  const breaches: QuotaBreach[] = [];
  for (const quota of args.quotas) {
    const breach = await evaluateStorageQuota({ ...args, quota, now });
    if (breach) breaches.push(breach);
  }
  return breaches[0] ?? null;
};

const evaluateProjectStorageQuotas = async (args: {
  projectId: number;
  addedBytes: number;
}): Promise<QuotaBreach | null> => {
  const quotas = (await db.Quota.findAll({
    where: { projectId: args.projectId, metric: 'storage_bytes' },
  })) as QuotaInstance[];
  if (quotas.length === 0) return null;
  return firstBreach({ quotas, ...(await measuredFootprint(args)) });
};

/**
 * The project's organization's caps, against the summed snapshots of every
 * project in it plus this request's delta.
 */
const evaluateOrganizationStorageQuotas = async (args: {
  projectId: number;
  addedBytes: number;
}): Promise<QuotaBreach | null> => {
  const project = await db.Project.findByPk(args.projectId, {
    attributes: ['organizationId'],
  });
  const organizationId = project?.organizationId ?? null;
  if (organizationId === null) return null;
  const quotas = (await db.Quota.findAll({
    where: { organizationId, metric: 'storage_bytes' },
  })) as QuotaInstance[];
  if (quotas.length === 0) return null;
  const storedBytes = await organizationSnapshotStoredBytes({ organizationId });
  log(
    'evaluateOrganizationStorageQuotas: organization=%d storedBytes=%d addedBytes=%d',
    organizationId,
    storedBytes,
    args.addedBytes
  );
  return firstBreach({
    quotas,
    currentBytes: storedBytes + args.addedBytes,
    measuredAt: new Date(),
  });
};

/**
 * Whether the write answers to its organization's cap. Required, so a new
 * corpus write states it: `exempt` is the evaluations corpus, which the
 * organization's footprint counts and its cap never refuses.
 */
export type OrganizationCap = 'refuses' | 'exempt';

/**
 * Evaluates the `storage_bytes` quotas a project answers to, its own and its
 * organization's, against what they store plus the bytes this request would
 * add. Returns the breach to refuse with, or `null` when the write is
 * admitted. The project's own breach is answered first.
 *
 * A project with no such quota costs one indexed `quotas` read per owner and
 * nothing else: a snapshot is only read once a cap exists to compare it to.
 */
const evaluateStorageQuotas = async (args: {
  projectId: number;
  addedBytes: number;
  organizationCap: OrganizationCap;
}): Promise<QuotaBreach | null> => {
  const projectBreach = await evaluateProjectStorageQuotas(args);
  if (projectBreach || args.organizationCap === 'exempt') return projectBreach;
  return evaluateOrganizationStorageQuotas(args);
};

/**
 * Refuses a corpus write whose project, or whose project's organization, is
 * over its `storage_bytes` cap.
 *
 * Fails **open** on infrastructure error, exactly as the generation gate does: a
 * quota is cost control, not authorization, so a day of unbounded growth beats
 * refusing every upload on a DB blip. A `DomainError` — the refusal itself —
 * is re-thrown rather than swallowed.
 */
export const assertStorageQuota = async (args: {
  subject: CallSubject;
  addedBytes: number;
  organizationCap: OrganizationCap;
}): Promise<void> => {
  let breach: QuotaBreach | null;
  try {
    breach = await evaluateStorageQuotas({
      projectId: args.subject.projectId,
      addedBytes: args.addedBytes,
      organizationCap: args.organizationCap,
    });
  } catch (error) {
    if (error instanceof DomainError) throw error;
    log('assertStorageQuota: failing open %O', loggableError(error));
    return;
  }
  if (breach) throw quotaBreachError(breach);
};

/** Byte length of caller-supplied text, as the corpus will store it. */
export const contentBytes = (content: string | undefined | null): number => {
  return content ? Buffer.byteLength(content, 'utf8') : 0;
};

/**
 * Byte length of a caller-supplied value the corpus stores as `jsonb`.
 *
 * An approximation: the snapshot measures the column's real stored width with
 * `pg_column_size`, which is not the serialization's length. It is the same
 * approximation a document's `content` delta already is — the derived weight
 * lands in the next snapshot either way — and it is worth more than counting
 * zero, which would let one enormous payload past a fresh cap.
 */
export const jsonBytes = (value: unknown): number => {
  if (value === undefined || value === null) return 0;
  return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
};
