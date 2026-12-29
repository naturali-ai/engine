import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import {
  type AssertedAuditEntry,
  writeAssertedAuditEntries,
} from 'src/lib/auditEntryWrites';
import {
  AUDIT_OUTCOMES,
  auditEntries,
  type AuditWriteScope,
  getAuditEntry,
  listAuditEntries,
  streamAuditEntriesNdjson,
} from 'src/lib/auditLog';
import { readsShowing } from 'src/lib/permissionCatalog';
import { principalFromAuthUser } from 'src/lib/principals';

import {
  type AuthenticatedContext,
  parseDateQuery,
  parseEnumListQuery,
  parsePagination,
  requireAuth,
  resolveWriteProjectId,
  resolveWriteProjectPublicId,
} from './helpers';
import { resolveListScope } from './listScope';
import { sendNdjson } from './ndjsonResponse';
import { authorizeOrganization } from './organizationAccess';
import { parseStringQuery } from './queryParams';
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
  owner: 'nobody',
});

/** Each audit action's organization action, checked on `srn:organization/<organization_id>/audit`. */
const ORGANIZATION_AUDIT_ACTIONS = {
  'audit:ListAuditEntries': 'organizations:ListAuditEntries',
  'audit:WriteAuditEntries': 'organizations:WriteAuditEntries',
} as const;

/** The organization `organization_id` names, once the caller may take `action` on its audit log. */
const authorizeOrganizationAudit = async (args: {
  ctx: AuthenticatedContext;
  organizationPublicId: string;
  projectPublicId: string | undefined;
  action: keyof typeof ORGANIZATION_AUDIT_ACTIONS;
}): Promise<{ id: number; publicId: string }> => {
  if (args.projectPublicId !== undefined) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'organization_id and project_id are mutually exclusive.'
    );
  }
  const group = await authorizeOrganization({
    ctx: args.ctx,
    organizationPublicId: args.organizationPublicId,
    action: ORGANIZATION_AUDIT_ACTIONS[args.action],
    organizationType: 'audit',
  });
  return { id: group.id as number, publicId: group.publicId as string };
};

/** The list's scope: an organization's own entries, or the projects the caller reaches. */
const listScope = async (
  ctx: AuthenticatedContext
): Promise<{ projectIds?: number[]; organizationId?: number }> => {
  const organizationPublicId = parseStringQuery({
    ctx,
    name: 'organization_id',
  });
  if (organizationPublicId !== undefined) {
    const organization = await authorizeOrganizationAudit({
      ctx,
      organizationPublicId,
      projectPublicId: parseStringQuery({ ctx, name: 'project_id' }),
      action: 'audit:ListAuditEntries',
    });
    return { organizationId: organization.id };
  }
  const { projectIds } = await resolveListScope({
    ctx,
    action: 'audit:ListAuditEntries',
    resourceType: 'audit',
    projectSelector: 'optional',
    owner: 'nobody',
  });
  return { projectIds };
};

auditLogRouter.get('/audit-log', async (ctx: Context) => {
  requireAuth(ctx);

  ctx.body = await listAuditEntries({
    ...(await listScope(ctx)),
    action: parseStringQuery({ ctx, name: 'action' }),
    outcomes: parseEnumListQuery({
      ctx,
      name: 'outcome',
      allowed: AUDIT_OUTCOMES,
    }),
    principalId: parseStringQuery({ ctx, name: 'principal_id' }),
    resourcePublicId: parseStringQuery({ ctx, name: 'resource_public_id' }),
    resourceSrn: parseStringQuery({ ctx, name: 'resource_srn' }),
    sourceName: parseStringQuery({ ctx, name: 'source_name' }),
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
  detail?: Record<string, unknown> | null;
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
    metadata: entry.detail ?? null,
    intentId: entry.intent_id ?? null,
    source: { type: entry.source.type, name: entry.source.name },
  };
};

/** Where a write lands: the organization it names, else one project. */
const writeScope = async (args: {
  ctx: AuthenticatedContext;
  organizationPublicId: string | undefined;
  projectPublicId: string | undefined;
}): Promise<AuditWriteScope> => {
  const { ctx } = args;
  if (args.organizationPublicId !== undefined) {
    return {
      organization: await authorizeOrganizationAudit({
        ctx,
        organizationPublicId: args.organizationPublicId,
        projectPublicId: args.projectPublicId,
        action: 'audit:WriteAuditEntries',
      }),
    };
  }
  const projectPublicId = resolveWriteProjectPublicId({
    ctx,
    projectPublicId: args.projectPublicId,
  });
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId,
    action: 'audit:WriteAuditEntries',
    resourceType: 'audit',
  });
  return { project: { id: projectId, publicId: projectPublicId } };
};

auditLogRouter.post('/audit-log', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as {
    project_id?: string;
    organization_id?: string;
    entries: WireAuditEntry[];
  };
  const scope = await writeScope({
    ctx,
    organizationPublicId: body.organization_id,
    projectPublicId: body.project_id,
  });
  const { principalType, principalId } = principalFromAuthUser(ctx.authUser);
  const data = await writeAssertedAuditEntries({
    scope,
    writer: {
      principalType,
      principalId,
      onBehalfOf: ctx.authUser.onBehalfOf ?? null,
    },
    entries: body.entries.map(assertedEntry),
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
    owner: 'nobody',
  });

  // The generator emits the snake_case read contract directly.
  sendNdjson({
    ctx,
    filename: `audit-log-${projectPublicId}.ndjson`,
    lines: streamAuditEntriesNdjson({
      projectIds,
      action: parseStringQuery({ ctx, name: 'action' }),
      outcomes: parseEnumListQuery({
        ctx,
        name: 'outcome',
        allowed: AUDIT_OUTCOMES,
      }),
      principalId: parseStringQuery({ ctx, name: 'principal_id' }),
      resourcePublicId: parseStringQuery({ ctx, name: 'resource_public_id' }),
      resourceSrn: parseStringQuery({ ctx, name: 'resource_srn' }),
      sourceName: parseStringQuery({ ctx, name: 'source_name' }),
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
