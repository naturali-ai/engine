import {
  generatePublicId,
  PUBLIC_ID_PREFIXES,
} from '@naturali/engine-postgresdb';
import {
  type AuditEntry,
  type AuditEntryInput,
  type AuditFinalOutcome,
  type AuditIntent,
  type AuditIntentInput,
  createAuditor,
} from '@ttoss/audit';
import createDebug from 'debug';
import { DomainError } from 'src/errors';

import {
  auditMetadata,
  createAuditEntrySink,
  insertAuditEntries,
} from './auditSink';
import { loggableError } from './loggableError';
import { projectSrn } from './srnNames';
import { isUniqueViolationOf } from './uniqueViolation';

const log = createDebug('naturali-engine:audit');

const AUDIT_ENTRY_ID_INDEX = 'audit_entries_public_id_unique';

/** The one sink every audit entry is stored through. */
const auditEntrySink = createAuditEntrySink({ insert: insertAuditEntries });

/** Every audit entry the engine records itself is stored through this auditor. */
export const auditor = createAuditor({
  sink: auditEntrySink,
  generateId: () => {
    return generatePublicId(PUBLIC_ID_PREFIXES.auditEntry);
  },
  onCompletionFailure: ({ intent, error }) => {
    log(
      'auditor: result of intent=%s not stored %o',
      intent.id,
      loggableError(error)
    );
  },
});

const auditUnavailable = (error: unknown): DomainError => {
  log('auditor: entry not stored %o', loggableError(error));
  return new DomainError(
    'AUDIT_UNAVAILABLE',
    'The audit log could not store this request’s entry, so nothing was applied.',
    { retry_after_seconds: 1 }
  );
};

/**
 * Stores the intent of an action with an effect; throws `AUDIT_UNAVAILABLE`
 * when it cannot, so the caller stops before the effect.
 */
export const beginAudited = async (
  input: AuditIntentInput
): Promise<AuditIntent> => {
  try {
    return await auditor.begin(input);
  } catch (error) {
    throw auditUnavailable(error);
  }
};

/** Stores an entry; throws `AUDIT_UNAVAILABLE` when it cannot. */
export const recordAudited = async (input: AuditEntryInput): Promise<void> => {
  try {
    await auditor.record(input);
  } catch (error) {
    throw auditUnavailable(error);
  }
};

/**
 * Stores entries another service asserted, the batch whole or not at all,
 * through the auditor's sink. Throws `AUDIT_ENTRY_EXISTS` when an id is
 * already stored and `AUDIT_UNAVAILABLE` when the store fails.
 */
export const writeAudited = async (entries: AuditEntry[]): Promise<void> => {
  try {
    await auditEntrySink.write({ entries });
  } catch (error) {
    if (isUniqueViolationOf({ error, index: AUDIT_ENTRY_ID_INDEX })) {
      throw new DomainError(
        'AUDIT_ENTRY_EXISTS',
        'An entry of this batch is already stored, so none of it was.'
      );
    }
    throw auditUnavailable(error);
  }
};

/**
 * An entry no principal authorized (a guardrail decision, a monitor-mode
 * breach): its principal columns stay null and its `action` names it.
 */
export type SystemAuditEntry = {
  projectId: number;
  projectPublicId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  detail: Record<string, unknown>;
};

const systemMetadata = (args: {
  entry: SystemAuditEntry;
  status: number | null;
}): Record<string, unknown> => {
  const { entry } = args;
  return auditMetadata({
    columns: {
      projectId: entry.projectId,
      projectPublicId: entry.projectPublicId,
      actsFor: null,
      onBehalfOf: null,
      resourceSrn: projectSrn({
        projectId: entry.projectPublicId,
        type: entry.resourceType,
        id: entry.resourceId,
      }),
      resourcePathSrn: null,
      resourcePublicId: null,
      status: args.status,
      source: null,
    },
    detail: entry.detail,
  });
};

/**
 * Stores the intent of a system entry before its effect; throws
 * `AUDIT_UNAVAILABLE` when it cannot.
 */
export const beginSystemAudited = (
  entry: SystemAuditEntry
): Promise<AuditIntent> => {
  return beginAudited({
    action: entry.action,
    actor: null,
    resource: { type: entry.resourceType, id: entry.resourceId },
    metadata: systemMetadata({ entry, status: null }),
  });
};

/**
 * Stores a system entry's result. Its `status` is `200`: the enacted outcome
 * lives in `detail`, since no response describes it.
 */
export const completeSystemAudited = (args: {
  intent: AuditIntent;
  entry: SystemAuditEntry;
  outcome: AuditFinalOutcome;
}): Promise<void> => {
  return args.intent.complete({
    outcome: args.outcome,
    metadata: systemMetadata({ entry: args.entry, status: 200 }),
  });
};
