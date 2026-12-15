import type { AuditEntry, AuditFinalOutcome } from '@ttoss/audit';
import createDebug from 'debug';
import { DomainError } from 'src/errors';

import type { ActsFor } from './actsFor';
import { findProjectAuditEntries } from './auditLog';
import { writeAudited } from './auditor';
import {
  AUDIT_COLUMNS_KEY,
  auditMetadata,
  type AuditSource,
} from './auditSink';
import type { OnBehalfOf } from './onBehalfOf';

const log = createDebug('naturali-engine:auditEntryWrites');

/** An entry a service asserts; its `actor` is whom the service says acted. */
export type AssertedAuditEntry = {
  id: string;
  occurredAt: Date;
  action: string;
  outcome: AuditFinalOutcome | 'pending';
  actor: ActsFor | null;
  resource: { type: string; id: string } | null;
  requestId: string | null;
  ip: string | null;
  userAgent: string | null;
  metadata: Record<string, unknown> | null;
  intentId: string | null;
  source: AuditSource;
};

const assertDistinctIds = (entries: AssertedAuditEntry[]): void => {
  const seen = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (seen.has(entry.id)) {
      throw new DomainError(
        'VALIDATION_FAILED',
        `entries[${index}].id repeats an id of the batch.`,
        { field: `entries[${index}].id` }
      );
    }
    seen.add(entry.id);
  }
};

// The engine stores its own columns under this metadata key.
const assertMetadataKeys = (entries: AssertedAuditEntry[]): void => {
  for (const [index, entry] of entries.entries()) {
    if (entry.metadata && AUDIT_COLUMNS_KEY in entry.metadata) {
      throw new DomainError(
        'VALIDATION_FAILED',
        `entries[${index}].metadata may not carry the key '${AUDIT_COLUMNS_KEY}'.`,
        { field: `entries[${index}].metadata.${AUDIT_COLUMNS_KEY}` }
      );
    }
  }
};

/**
 * Stores a batch of entries a service asserts, whole or not at all. The
 * writing credential is the entry's principal; the asserted actor is its
 * `acts_for`, and `source` marks it as asserted.
 */
export const writeAssertedAuditEntries = async (args: {
  project: { id: number; publicId: string };
  writer: {
    principalType: string;
    principalId: string;
    onBehalfOf: OnBehalfOf | null;
  };
  entries: AssertedAuditEntry[];
}) => {
  const { project, writer, entries } = args;
  log(
    'writeAssertedAuditEntries: projectId=%s count=%d',
    project.publicId,
    entries.length
  );
  assertDistinctIds(entries);
  assertMetadataKeys(entries);
  const stored: AuditEntry[] = entries.map((entry) => {
    return {
      id: entry.id,
      occurredAt: entry.occurredAt,
      action: entry.action,
      outcome: entry.outcome,
      actor: { type: writer.principalType, id: writer.principalId },
      resource: entry.resource,
      requestId: entry.requestId,
      ip: entry.ip,
      userAgent: entry.userAgent,
      intentId: entry.intentId,
      metadata: auditMetadata({
        columns: {
          projectId: project.id,
          projectPublicId: project.publicId,
          actsFor: entry.actor,
          onBehalfOf: writer.onBehalfOf,
          resourceSrn: null,
          resourcePathSrn: null,
          resourcePublicId: null,
          status: null,
          source: entry.source,
        },
        detail: entry.metadata,
      }),
    };
  });
  await writeAudited(stored);
  return findProjectAuditEntries({
    ids: entries.map((entry) => {
      return entry.id;
    }),
    project,
  });
};
