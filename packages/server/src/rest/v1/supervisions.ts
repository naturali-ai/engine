import type { JsonObject, JsonValue } from '@naturali/control';
import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import {
  actionStopNotFound,
  getActionStop,
  listActionStops,
  releaseStop,
  stopActions,
} from 'src/lib/actionStops';
import { senderOf } from 'src/lib/identifiedPrincipal';
import { rowSrn } from 'src/lib/srnNames';
import { createSupervision } from 'src/lib/supervisionCreate';
import {
  previewSubjectPurge,
  purgeSubject,
  purgeSupervisionContent,
} from 'src/lib/supervisionErasure';
import { submitEvent } from 'src/lib/supervisionEvents';
import {
  auditSupervision,
  exportSupervision,
  listRecords,
} from 'src/lib/supervisionHistory';
import {
  getSupervisionKind,
  kindNotFound,
  listSupervisionKinds,
  publishSupervisionKind,
} from 'src/lib/supervisionKinds';
import { previewEvent } from 'src/lib/supervisionPreview';
import {
  getSupervision,
  listSupervisions,
  loadSupervision,
  supervisionNotFound,
} from 'src/lib/supervisions';

import {
  parseEnumQuery,
  parsePagination,
  requestPrincipalFromCtx,
  requireAuth,
  resolveWriteProjectId,
  resolveWriteProjectPublicId,
} from './helpers';
import { idempotencyKeyOf } from './idempotencyKey';
import { resolveListScope } from './listScope';
import { sendNdjson } from './ndjsonResponse';
import { parseStringQuery } from './queryParams';
import { requireAllowed } from './resourceAccess';

const supervisionsRouter = new Router<Context>();

type Written = { action: string; resourceType: string };

/** The project a body names, once the caller may write there. */
export const writeScope = async (args: Written & { ctx: Context }) => {
  const { ctx } = args;
  const { project_id } = ctx.request.body as { project_id?: string };
  const projectPublicId = resolveWriteProjectPublicId({
    ctx,
    projectPublicId: project_id,
  });
  const projectId = await resolveWriteProjectId({ ...args, projectPublicId });
  return { projectId, projectPublicId };
};

supervisionsRouter.post('/supervision-kinds', async (ctx: Context) => {
  requireAuth(ctx);
  const scope = await writeScope({
    ctx,
    action: 'supervisions:PublishSupervisionKind',
    resourceType: 'supervision_kind',
  });
  const { content } = ctx.request.body as { content: JsonObject };
  const { kind, created } = await publishSupervisionKind({ ...scope, content });
  ctx.status = created ? 201 : 200;
  ctx.body = kind;
});

supervisionsRouter.get('/supervision-kinds', async (ctx: Context) => {
  const { projectIds } = await resolveListScope({
    ctx,
    action: 'supervisions:ListSupervisionKinds',
    resourceType: 'supervision_kind',
    projectSelector: 'optional',
  });
  ctx.body = await listSupervisionKinds({
    projectIds,
    key: parseStringQuery({ ctx, name: 'key' }),
    ...parsePagination(ctx),
  });
});

supervisionsRouter.get('/supervision-kinds/:kind_id', async (ctx: Context) => {
  requireAuth(ctx);
  const id = ctx.params.kind_id;
  const kind = await getSupervisionKind({ id });
  await requireAllowed({
    ctx,
    check: {
      projectPublicId: kind.project_id,
      action: 'supervisions:GetSupervisionKind',
      resource: kind.srn,
    },
    notFound: kindNotFound(id),
  });
  ctx.body = kind;
});

supervisionsRouter.post('/supervisions', async (ctx: Context) => {
  requireAuth(ctx);
  const scope = await writeScope({
    ctx,
    action: 'supervisions:CreateSupervision',
    resourceType: 'supervision',
  });
  const { kind, config } = ctx.request.body as {
    kind: { key: string; version: number };
    config: JsonObject;
  };
  ctx.body = await createSupervision({
    ...scope,
    creator: await senderOf(ctx.authUser),
    kind,
    config,
  });
  ctx.status = 201;
});

const booleanQuery = (ctx: Context, name: string): boolean | undefined => {
  const value = parseEnumQuery({ ctx, name, allowed: ['true', 'false'] });
  return value === undefined ? undefined : value === 'true';
};

supervisionsRouter.get('/supervisions', async (ctx: Context) => {
  const { projectIds } = await resolveListScope({
    ctx,
    action: 'supervisions:ListSupervisions',
    resourceType: 'supervision',
    projectSelector: 'optional',
  });
  ctx.body = await listSupervisions({
    projectIds,
    kind: parseStringQuery({ ctx, name: 'kind' }),
    subject: parseStringQuery({ ctx, name: 'subject' }),
    pendingAction: booleanQuery(ctx, 'pending_action'),
    suspendedAction: booleanQuery(ctx, 'suspended_action'),
    needsPerson: booleanQuery(ctx, 'needs_person'),
    due: booleanQuery(ctx, 'due'),
    ...parsePagination(ctx),
  });
});

/** The supervision a path names, once the caller may do `action` on it. */
const allowedSupervision = async (args: { ctx: Context; action: string }) => {
  const { ctx, action } = args;
  requireAuth(ctx);
  const id = ctx.params.supervision_id;
  const row = await loadSupervision(id);
  await requireAllowed({
    ctx,
    check: {
      projectPublicId: row.project.publicId,
      action,
      resource: rowSrn({ type: 'supervision', row }),
    },
    notFound: supervisionNotFound(id),
  });
  return row;
};

supervisionsRouter.get(
  '/supervisions/:supervision_id',
  async (ctx: Context) => {
    const supervision = await allowedSupervision({
      ctx,
      action: 'supervisions:GetSupervision',
    });
    ctx.body = await getSupervision(supervision.publicId);
  }
);

supervisionsRouter.post(
  '/supervisions/:supervision_id/events',
  async (ctx: Context) => {
    const supervision = await allowedSupervision({
      ctx,
      action: 'supervisions:SubmitSupervisionEvent',
    });
    requireAuth(ctx);
    const body = ctx.request.body as {
      event: { id: string; type: string; input?: JsonValue };
      expected_generation: number;
    };
    ctx.body = await submitEvent({
      supervision,
      event: {
        id: body.event.id,
        type: body.event.type,
        input: body.event.input ?? null,
        cause: null,
        principal: await senderOf(ctx.authUser),
      },
      expectedGeneration: body.expected_generation,
    });
  }
);

supervisionsRouter.post(
  '/supervisions/:supervision_id/preview',
  async (ctx: Context) => {
    const supervision = await allowedSupervision({
      ctx,
      action: 'supervisions:PreviewSupervisionEvent',
    });
    requireAuth(ctx);
    const { event } = ctx.request.body as {
      event: { type: string; input?: JsonValue };
    };
    ctx.body = await previewEvent({
      supervision,
      event: {
        id: null,
        type: event.type,
        input: event.input ?? null,
        cause: null,
        principal: await senderOf(ctx.authUser),
      },
    });
  }
);

const MAX_GENERATION = 2 ** 31 - 1;

/** The generation a reader already has. */
const afterQuery = (ctx: Context): number | undefined => {
  const value = parseStringQuery({ ctx, name: 'after' });
  if (value === undefined) return undefined;
  const after = /^\d+$/.test(value) ? Number(value) : Infinity;
  if (after > MAX_GENERATION) {
    throw new DomainError('VALIDATION_FAILED', 'after must be a generation.', {
      field: 'after',
    });
  }
  return after;
};

supervisionsRouter.get(
  '/supervisions/:supervision_id/records',
  async (ctx: Context) => {
    const supervision = await allowedSupervision({
      ctx,
      action: 'supervisions:ListSupervisionRecords',
    });
    ctx.body = await listRecords({
      supervision,
      after: afterQuery(ctx),
      ...parsePagination(ctx),
    });
  }
);

supervisionsRouter.get(
  '/supervisions/:supervision_id/audit',
  async (ctx: Context) => {
    const supervision = await allowedSupervision({
      ctx,
      action: 'supervisions:AuditSupervision',
    });
    ctx.body = await auditSupervision({ supervision });
  }
);

supervisionsRouter.get(
  '/supervisions/:supervision_id/export',
  async (ctx: Context) => {
    const supervision = await allowedSupervision({
      ctx,
      action: 'supervisions:ExportSupervision',
    });
    sendNdjson({
      ctx,
      filename: `${supervision.publicId}.ndjson`,
      lines: exportSupervision({ supervision, after: afterQuery(ctx) }),
    });
  }
);

supervisionsRouter.delete(
  '/supervisions/:supervision_id/content',
  async (ctx: Context) => {
    const supervision = await allowedSupervision({
      ctx,
      action: 'supervisions:PurgeSupervisionContent',
    });
    ctx.body = await purgeSupervisionContent({
      supervision,
      principal: requestPrincipalFromCtx(ctx),
    });
  }
);

supervisionsRouter.post('/supervision-purges', async (ctx: Context) => {
  requireAuth(ctx);
  const scope = await writeScope({
    ctx,
    action: 'supervisions:CreateSupervisionPurge',
    resourceType: 'supervision',
  });
  const { subject } = ctx.request.body as { subject: string };
  const principal = requestPrincipalFromCtx(ctx);
  ctx.body = await purgeSubject({ ...scope, subject, principal });
});

supervisionsRouter.post('/supervision-purges/preview', async (ctx: Context) => {
  requireAuth(ctx);
  const scope = await writeScope({
    ctx,
    action: 'supervisions:PreviewSupervisionPurge',
    resourceType: 'supervision',
  });
  const { subject } = ctx.request.body as { subject: string };
  ctx.body = await previewSubjectPurge({ ...scope, subject });
});

supervisionsRouter.post('/action-stops', async (ctx: Context) => {
  requireAuth(ctx);
  const scope = await writeScope({
    ctx,
    action: 'supervisions:CreateActionStop',
    resourceType: 'action_stop',
  });
  const { reason } = ctx.request.body as { reason: string };
  const sender = await senderOf(ctx.authUser);
  const { stop, created } = await stopActions({
    ...scope,
    reason,
    sender,
    idempotencyKey: idempotencyKeyOf(ctx),
  });
  ctx.status = created ? 201 : 200;
  ctx.body = stop;
});

supervisionsRouter.get('/action-stops', async (ctx: Context) => {
  const { projectIds } = await resolveListScope({
    ctx,
    action: 'supervisions:ListActionStops',
    resourceType: 'action_stop',
    projectSelector: 'optional',
  });
  ctx.body = await listActionStops({ projectIds, ...parsePagination(ctx) });
});

const allowedStop = async (args: { ctx: Context; action: string }) => {
  const { ctx, action } = args;
  requireAuth(ctx);
  const id = ctx.params.stop_id;
  const stop = await getActionStop({ id });
  await requireAllowed({
    ctx,
    check: { projectPublicId: stop.project_id, action, resource: stop.srn },
    notFound: actionStopNotFound(id),
  });
  return stop;
};

supervisionsRouter.get('/action-stops/:stop_id', async (ctx: Context) => {
  ctx.body = await allowedStop({ ctx, action: 'supervisions:GetActionStop' });
});

supervisionsRouter.post(
  '/action-stops/:stop_id/release',
  async (ctx: Context) => {
    const { id } = await allowedStop({
      ctx,
      action: 'supervisions:ReleaseActionStop',
    });
    requireAuth(ctx);
    ctx.body = await releaseStop({ id, sender: await senderOf(ctx.authUser) });
  }
);

export { supervisionsRouter };
