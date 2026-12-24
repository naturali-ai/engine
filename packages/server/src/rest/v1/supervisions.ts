import type { JsonObject, JsonValue } from '@naturali/control';
import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import {
  actionStopNotFound,
  getActionStop,
  listActionStops,
  releaseStop,
  stopActions,
} from 'src/lib/actionStops';
import { senderOf } from 'src/lib/identifiedPrincipal';
import { createSupervision } from 'src/lib/supervisionCreate';
import { submitEvent } from 'src/lib/supervisionEvents';
import {
  getSupervisionKind,
  kindNotFound,
  listSupervisionKinds,
  publishSupervisionKind,
} from 'src/lib/supervisionKinds';
import {
  listSupervisions,
  loadSupervision,
  mapSupervision,
  supervisionNotFound,
} from 'src/lib/supervisions';

import {
  parsePagination,
  requireAuth,
  resolveWriteProjectId,
  resolveWriteProjectPublicId,
} from './helpers';
import { oneQueryValue } from './ledgers';
import { resolveListScope } from './listScope';
import { requireAllowed } from './resourceAccess';

const supervisionsRouter = new Router<Context>();

type Written = { action: string; resourceType: string };

/** The project a body names, once the caller may write there. */
const writeScope = async (args: Written & { ctx: Context }) => {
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
    key: oneQueryValue(ctx, 'key'),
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

supervisionsRouter.get('/supervisions', async (ctx: Context) => {
  const { projectIds } = await resolveListScope({
    ctx,
    action: 'supervisions:ListSupervisions',
    resourceType: 'supervision',
    projectSelector: 'optional',
  });
  ctx.body = await listSupervisions({
    projectIds,
    kind: oneQueryValue(ctx, 'kind'),
    status: oneQueryValue(ctx, 'status'),
    subject: oneQueryValue(ctx, 'subject'),
    ...parsePagination(ctx),
  });
});

/** The supervision a path names, once the caller may do `action` on it. */
const allowedSupervision = async (args: { ctx: Context; action: string }) => {
  const { ctx, action } = args;
  requireAuth(ctx);
  const id = ctx.params.supervision_id;
  const row = await loadSupervision(id);
  const supervision = mapSupervision(row);
  await requireAllowed({
    ctx,
    check: {
      projectPublicId: supervision.project_id,
      action,
      resource: supervision.srn,
    },
    notFound: supervisionNotFound(id),
  });
  return { row, supervision };
};

supervisionsRouter.get(
  '/supervisions/:supervision_id',
  async (ctx: Context) => {
    const { supervision } = await allowedSupervision({
      ctx,
      action: 'supervisions:GetSupervision',
    });
    ctx.body = supervision;
  }
);

supervisionsRouter.post(
  '/supervisions/:supervision_id/events',
  async (ctx: Context) => {
    const { row } = await allowedSupervision({
      ctx,
      action: 'supervisions:SubmitSupervisionEvent',
    });
    requireAuth(ctx);
    const body = ctx.request.body as {
      event_id: string;
      expected_generation: number;
      type: string;
      input?: JsonValue;
    };
    ctx.body = await submitEvent({
      supervision: row,
      event: {
        id: body.event_id,
        type: body.type,
        input: body.input ?? null,
        cause: null,
        principal: await senderOf(ctx.authUser),
      },
      expectedGeneration: body.expected_generation,
    });
  }
);

supervisionsRouter.post('/action-stops', async (ctx: Context) => {
  requireAuth(ctx);
  const scope = await writeScope({
    ctx,
    action: 'supervisions:CreateActionStop',
    resourceType: 'action_stop',
  });
  const { reason } = ctx.request.body as { reason: string };
  const sender = await senderOf(ctx.authUser);
  ctx.body = await stopActions({ ...scope, reason, sender });
  ctx.status = 201;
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
