import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { senderOf } from 'src/lib/identifiedPrincipal';
import {
  createLegalHold,
  getLegalHold,
  legalHoldNotFound,
  listLegalHolds,
  releaseLegalHold,
} from 'src/lib/legalHolds';

import { parsePagination, requireAuth } from './helpers';
import { resolveListScope } from './listScope';
import { requireAllowed } from './resourceAccess';
import { writeScope } from './supervisions';

const legalHoldsRouter = new Router<Context>();

legalHoldsRouter.post('/legal-holds', async (ctx: Context) => {
  requireAuth(ctx);
  const scope = await writeScope({
    ctx,
    action: 'supervisions:CreateLegalHold',
    resourceType: 'legal_hold',
  });
  const { reason } = ctx.request.body as { reason: string };
  const sender = await senderOf(ctx.authUser);
  ctx.status = 201;
  ctx.body = await createLegalHold({ ...scope, reason, sender });
});

legalHoldsRouter.get('/legal-holds', async (ctx: Context) => {
  const { projectIds } = await resolveListScope({
    ctx,
    action: 'supervisions:ListLegalHolds',
    resourceType: 'legal_hold',
    projectSelector: 'optional',
    owner: 'nobody',
  });
  ctx.body = await listLegalHolds({ projectIds, ...parsePagination(ctx) });
});

const allowedHold = async (args: { ctx: Context; action: string }) => {
  const { ctx, action } = args;
  requireAuth(ctx);
  const id = ctx.params.hold_id;
  const hold = await getLegalHold({ id });
  await requireAllowed({
    ctx,
    check: { projectPublicId: hold.project_id, action, resource: hold.srn },
    notFound: legalHoldNotFound(id),
  });
  return hold;
};

legalHoldsRouter.get('/legal-holds/:hold_id', async (ctx: Context) => {
  ctx.body = await allowedHold({ ctx, action: 'supervisions:GetLegalHold' });
});

legalHoldsRouter.post('/legal-holds/:hold_id/release', async (ctx: Context) => {
  const { id } = await allowedHold({
    ctx,
    action: 'supervisions:ReleaseLegalHold',
  });
  requireAuth(ctx);
  const sender = await senderOf(ctx.authUser);
  ctx.body = await releaseLegalHold({ id, sender });
});

export { legalHoldsRouter };
