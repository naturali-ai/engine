import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError, notFound } from 'src/errors';
import { resolveOwnerActorDbId } from 'src/lib/actorOwnership';
import type { RetrievalMode } from 'src/lib/conversationRetrieval';
import {
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  updateConversation,
} from 'src/lib/conversations';
import { emptyPage } from 'src/lib/pagination';
import { readTagQuery } from 'src/lib/tags';

import { requireConversationAccess } from './conversationHelpers';
import { conversationSubResourcesRouter } from './conversationSubResources';
import {
  parsePagination,
  requestPrincipalFromCtx,
  requireAuth,
  resolveWriteProjectId,
} from './helpers';
import { resolveListScope } from './listScope';
import { parseStringQuery } from './queryParams';
import { compileReadPolicy } from './readPolicy';
import { namedListOwner, servedCreateActor } from './servedActor';
import { readBodySystemTags } from './tagRoutes';

const conversationsRouter = new Router<Context>();

conversationsRouter.get('/conversations', async (ctx: Context) => {
  requireAuth(ctx);

  const tags = readTagQuery(ctx.query.tags);
  const { limit, cursor } = parsePagination(ctx);

  const { projectIds, projectPublicId, actorId } = await resolveListScope({
    ctx,
    action: 'conversations:ListConversations',
    resourceType: 'conversation',
    projectSelector: 'optional',
    owner: namedListOwner({
      ctx,
      actorId: parseStringQuery({ ctx, name: 'actor_id' }),
    }),
  });

  const { where: policyWhere, hasAccess } = await compileReadPolicy({
    ctx,
    projectPublicId,
    projectIds,
    action: 'conversations:ListConversations',
    resourceType: 'conversation',
  });
  if (!hasAccess) {
    ctx.body = emptyPage({ limit, cursor });
    return;
  }

  ctx.body = await listConversations({
    projectIds,
    actorId,
    tags,
    policyWhere,
    limit,
    cursor,
  });
});

conversationsRouter.get(
  '/conversations/:conversation_id',
  async (ctx: Context) => {
    requireAuth(ctx);

    const conversation = await getConversation({
      id: ctx.params.conversation_id,
    });
    if (!conversation) {
      throw notFound({ noun: 'Conversation', id: ctx.params.conversation_id });
    }

    await requireConversationAccess({
      ctx,
      conversation,
      action: 'conversations:GetConversation',
      notFound: notFound({
        noun: 'Conversation',
        id: ctx.params.conversation_id,
      }),
    });

    ctx.body = conversation;
  }
);

conversationsRouter.post('/conversations', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as {
    project_id?: string;
    status?: string;
    name?: string | null;
    actor_id?: string | null;
    retrieval?: RetrievalMode | null;
  };
  const systemTags = await readBodySystemTags({
    ctx,
    action: 'conversations:UpdateConversationSystemTags',
  });

  const targetProjectId = await resolveWriteProjectId({
    ctx,
    projectPublicId: body.project_id,
    action: 'conversations:CreateConversation',
    resourceType: 'conversation',
  });
  const projectId = Number(targetProjectId);
  const conversation = await createConversation({
    projectId,
    status: body.status,
    name: body.name ?? null,
    actorId: await resolveOwnerActorDbId({
      actorId: servedCreateActor({ ctx, actorId: body.actor_id || null }),
      projectId,
      projectLabel: "the conversation's project",
    }),
    retrieval: body.retrieval ?? null,
    systemTags,
  });
  ctx.status = 201;
  ctx.body = conversation;
});

conversationsRouter.patch(
  '/conversations/:conversation_id',
  async (ctx: Context) => {
    requireAuth(ctx);

    const body = ctx.request.body as {
      status?: string;
      name?: string | null;
      retrieval?: RetrievalMode | null;
      system_tags?: unknown;
    };

    if (
      body.status === undefined &&
      body.name === undefined &&
      body.retrieval === undefined &&
      body.system_tags === undefined
    ) {
      throw new DomainError(
        'VALIDATION_FAILED',
        'At least one of status, name, retrieval or system_tags is required'
      );
    }

    const conversation = await getConversation({
      id: ctx.params.conversation_id,
    });

    if (!conversation) {
      throw notFound({ noun: 'Conversation', id: ctx.params.conversation_id });
    }

    await requireConversationAccess({
      ctx,
      conversation,
      action: 'conversations:UpdateConversation',
      notFound: notFound({
        noun: 'Conversation',
        id: ctx.params.conversation_id,
      }),
    });
    const systemTags = await readBodySystemTags({
      ctx,
      action: 'conversations:UpdateConversationSystemTags',
    });

    const updated = await updateConversation({
      id: ctx.params.conversation_id,
      status: body.status,
      name: body.name,
      retrieval: body.retrieval,
      systemTags,
      embedAs: requestPrincipalFromCtx(ctx),
    });

    ctx.body = updated;
  }
);

conversationsRouter.delete(
  '/conversations/:conversation_id',
  async (ctx: Context) => {
    requireAuth(ctx);

    const conversation = await getConversation({
      id: ctx.params.conversation_id,
    });

    if (!conversation) {
      throw notFound({ noun: 'Conversation', id: ctx.params.conversation_id });
    }

    await requireConversationAccess({
      ctx,
      conversation,
      action: 'conversations:DeleteConversation',
      notFound: notFound({
        noun: 'Conversation',
        id: ctx.params.conversation_id,
      }),
    });

    await deleteConversation({ id: ctx.params.conversation_id });

    ctx.status = 204;
  }
);

conversationsRouter.use(conversationSubResourcesRouter.routes());
conversationsRouter.use(conversationSubResourcesRouter.allowedMethods());

export { conversationsRouter };
