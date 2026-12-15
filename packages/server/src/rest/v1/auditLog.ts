import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import {
  type AssertedAuditEntry,
  writeAssertedAuditEntries,
} from 'src/lib/auditEntryWrites';
import {
  AUDIT_OUTCOMES,
  auditEntries,
  getAuditEntry,
  listAuditEntries,
  streamAuditEntriesNdjson,
} from 'src/lib/auditLog';
import { readsShowing } from 'src/lib/permissionCatalog';
import { principalFromAuthUser } from 'src/lib/principals';

import {
  parseDateQuery,
  parseEnumListQuery,
  parsePagination,
  requireAuth,
  resolveWriteProjectId,
  resolveWriteProjectPublicId,
} from './helpers';
import { resolveListScope } from './listScope';
import { sendNdjson } from './ndjsonResponse';
import { makeItemRouteAuthorizer } from './resourceAccess';

const auditLogRouter = new Router<Context>();

/**
 * Every `/audit-log/:entry_id` route authorizes against the entry's own SRN rather than the
 * project wildcard a statement naming one entry can never match.
 */
const auditEntryAccess = makeItemRouteAuthorizer({
  findScope: auditEntries.findScope,
  resourceType: 'audit',
  shownBy: readsShowing({ module: 'audit', noun: 'AuditEntry' }),
  param: 'entry_id',
  label: 'Audit entry',
});

auditLogRouter.get('/audit-log', async (ctx: Context) => {
  requireAuth(ctx);

  const { projectIds } = await resolveListScope({
    ctx,
    action: 'audit:ListAuditEntries',
    resourceType: 'audit',
    projectSelector: 'optional',
  });

  ctx.body = await listAuditEntries({
    projectIds,
    action: ctx.query.action as string | undefined,
    outcomes: parseEnumListQuery({
      ctx,
      name: 'outcome',
      allowed: AUDIT_OUTCOMES,
    }),
    principalId: ctx.query.principal_id as string | undefined,
    resourcePublicId: ctx.query.resource_public_id as string | undefined,
    resourceSrn: ctx.query.resource_srn as string | undefined,
    sourceName: ctx.query.source_name as string | undefined,
    from: parseDateQuery({ ctx, name: 'from' }),
    to: parseDateQuery({ ctx, name: 'to' }),
    ...parsePagination(ctx),
  });
});

type WireAuditEntry = {
  id: string;
  occurred_at: string;
  action: string;
  outcome: AssertedAuditEntry['outcome'];
  actor?: AssertedAuditEntry['actor'];
  resource?: AssertedAuditEntry['resource'];
  request_id?: string | null;
  ip?: string | null;
  user_agent?: string | null;
  metadata?: Record<string, unknown> | null;
  intent_id?: string | null;
  source: AssertedAuditEntry['source'];
};

const assertedEntry = (entry: WireAuditEntry): AssertedAuditEntry => {
  return {
    id: entry.id,
    occurredAt: new Date(entry.occurred_at),
    action: entry.action,
    outcome: entry.outcome,
    actor: entry.actor ?? null,
    resource: entry.resource ?? null,
    requestId: entry.request_id ?? null,
    ip: entry.ip ?? null,
    userAgent: entry.user_agent ?? null,
    metadata: entry.metadata ?? null,
    intentId: entry.intent_id ?? null,
    source: { type: entry.source.type, name: entry.source.name },
  };
};

auditLogRouter.post('/audit-log', async (ctx: Context) => {
  requireAuth(ctx);
  const { project_id: requestedProjectId, entries } = ctx.request.body as {
    project_id?: string;
    entries: WireAuditEntry[];
  };
  const projectPublicId = resolveWriteProjectPublicId({
    ctx,
    projectPublicId: requestedProjectId,
  });
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId,
    action: 'audit:WriteAuditEntries',
    resourceType: 'audit',
  });
  const { principalType, principalId } = principalFromAuthUser(ctx.authUser);
  const data = await writeAssertedAuditEntries({
    project: { id: projectId, publicId: projectPublicId },
    writer: {
      principalType,
      principalId,
      onBehalfOf: ctx.authUser.onBehalfOf ?? null,
    },
    entries: entries.map(assertedEntry),
  });
  ctx.status = 201;
  ctx.body = { data };
});

// Registered before `/audit-log/:entry_id` so `export` is matched as a literal
// path segment rather than swallowed as an entry id.
auditLogRouter.get('/audit-log/export', async (ctx: Context) => {
  requireAuth(ctx);

  // Export is deliberately per-project: an unbounded cross-project dump is a
  // different (and much larger) egress surface than this endpoint offers.
  const { projectIds, projectPublicId } = await resolveListScope({
    ctx,
    action: 'audit:ExportAuditEntries',
    resourceType: 'audit',
    projectSelector: 'implied',
  });

  // The generator emits the snake_case read contract directly.
  sendNdjson({
    ctx,
    filename: `audit-log-${projectPublicId}.ndjson`,
    lines: streamAuditEntriesNdjson({
      projectIds,
      action: ctx.query.action as string | undefined,
      outcomes: parseEnumListQuery({
        ctx,
        name: 'outcome',
        allowed: AUDIT_OUTCOMES,
      }),
      principalId: ctx.query.principal_id as string | undefined,
      resourcePublicId: ctx.query.resource_public_id as string | undefined,
      resourceSrn: ctx.query.resource_srn as string | undefined,
      sourceName: ctx.query.source_name as string | undefined,
      from: parseDateQuery({ ctx, name: 'from' }),
      to: parseDateQuery({ ctx, name: 'to' }),
    }),
  });
});

auditLogRouter.get('/audit-log/:entry_id', async (ctx: Context) => {
  const { projectIds } = await auditEntryAccess.authorizeRead({
    ctx,
    action: 'audit:GetAuditEntry',
  });

  ctx.body = await getAuditEntry({ id: ctx.params.entry_id, projectIds });
});

export { auditLogRouter };
