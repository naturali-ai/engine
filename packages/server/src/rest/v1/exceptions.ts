import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { notFound } from 'src/errors';
import {
  acknowledgeException,
  EXCEPTION_KINDS,
  EXCEPTION_SEVERITIES,
  EXCEPTION_STATUSES,
  getException,
  listExceptions,
  type MappedException,
  resolveException,
} from 'src/lib/exceptions';
import { projectSrn } from 'src/lib/srnNames';

import {
  parseEnumListQuery,
  parseEnumQuery,
  parsePagination,
  requestPrincipalFromCtx,
  requireAuth,
} from './helpers';
import { resolveListScope } from './listScope';
import { parseStringQuery } from './queryParams';
import { requireAllowed } from './resourceAccess';
import { assertServedActorItem, namedListOwner } from './servedActor';

const exceptionsRouter = new Router<Context>();

/**
 * The exception an item route names, once the caller may perform `action` on
 * it. A request serving an actor reaches only that actor's own.
 */
const requireExceptionAccess = async (args: {
  ctx: Context;
  action: string;
}): Promise<MappedException> => {
  const { ctx, action } = args;
  const id = ctx.params.exception_id;
  const exceptionNotFound = () => {
    return notFound({ noun: 'Exception', id, code: 'EXCEPTION_NOT_FOUND' });
  };
  const exception = await getException({ id });
  const projectPublicId = exception.project_id!;

  await requireAllowed({
    ctx,
    check: {
      projectPublicId,
      action,
      // Item-level SRN so a project-scoped principal, whose policy grants an
      // SRN pattern and never the bare `*`, is authorized.
      resource: projectSrn({
        projectId: projectPublicId,
        type: 'exception',
        id: exception.id,
      }),
    },
    notFound: exceptionNotFound(),
  });
  assertServedActorItem({
    ctx,
    actorId: exception.actor_id,
    notFound: exceptionNotFound,
  });

  return exception;
};

exceptionsRouter.get('/exceptions', async (ctx: Context) => {
  requireAuth(ctx);

  const { projectIds, actorId } = await resolveListScope({
    ctx,
    action: 'exceptions:ListExceptions',
    resourceType: 'exception',
    projectSelector: 'optional',
    owner: namedListOwner({
      ctx,
      actorId: parseStringQuery({ ctx, name: 'actor_id' }),
    }),
  });

  ctx.body = await listExceptions({
    projectIds,
    statuses: parseEnumListQuery({
      ctx,
      name: 'status',
      allowed: EXCEPTION_STATUSES,
    }),
    severity: parseEnumQuery({
      ctx,
      name: 'severity',
      allowed: EXCEPTION_SEVERITIES,
    }),
    kind: parseEnumQuery({ ctx, name: 'kind', allowed: EXCEPTION_KINDS }),
    actorId,
    ...parsePagination(ctx),
  });
});

exceptionsRouter.get('/exceptions/:exception_id', async (ctx: Context) => {
  requireAuth(ctx);

  ctx.body = await requireExceptionAccess({
    ctx,
    action: 'exceptions:GetException',
  });
});

exceptionsRouter.post(
  '/exceptions/:exception_id/acknowledge',
  async (ctx: Context) => {
    requireAuth(ctx);

    await requireExceptionAccess({
      ctx,
      action: 'exceptions:AcknowledgeException',
    });

    ctx.body = await acknowledgeException({
      id: ctx.params.exception_id,
      acknowledgedBy: requestPrincipalFromCtx(ctx),
    });
  }
);

exceptionsRouter.post(
  '/exceptions/:exception_id/resolve',
  async (ctx: Context) => {
    requireAuth(ctx);

    await requireExceptionAccess({
      ctx,
      action: 'exceptions:ResolveException',
    });

    const body = ctx.request.body as { note?: string };

    ctx.body = await resolveException({
      id: ctx.params.exception_id,
      resolvedBy: requestPrincipalFromCtx(ctx),
      note: body.note ?? null,
    });
  }
);

export { exceptionsRouter };
