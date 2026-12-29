import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { identifiedPrincipal } from 'src/lib/identifiedPrincipal';
import {
  type ObservationInput,
  readObservation,
} from 'src/lib/observationBody';
import {
  getObservation,
  listObservations,
  observationNotFound,
} from 'src/lib/observations';
import { recordObservation } from 'src/lib/observationWrite';

import {
  parsePagination,
  requireAuth,
  resolveWriteProjectId,
  resolveWriteProjectPublicId,
} from './helpers';
import { idempotencyKeyOf } from './idempotencyKey';
import { resolveListScope } from './listScope';
import { parseDateQuery, parseStringQuery } from './queryParams';
import { requireAllowed } from './resourceAccess';

const observationsRouter = new Router<Context>();

observationsRouter.post('/observations', async (ctx: Context) => {
  requireAuth(ctx);
  const body = ctx.request.body as ObservationInput & { project_id?: string };
  const projectPublicId = resolveWriteProjectPublicId({
    ctx,
    projectPublicId: body.project_id,
  });
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId,
    action: 'observations:CreateObservation',
    resourceType: 'observation',
  });
  const { observation, created } = await recordObservation({
    projectId,
    projectPublicId,
    observer: await identifiedPrincipal(ctx.authUser),
    content: readObservation(body),
    idempotencyKey: idempotencyKeyOf(ctx),
  });
  ctx.status = created ? 201 : 200;
  ctx.body = observation;
});

observationsRouter.get('/observations', async (ctx: Context) => {
  const { projectIds } = await resolveListScope({
    ctx,
    action: 'observations:ListObservations',
    resourceType: 'observation',
    projectSelector: 'optional',
    owner: 'nobody',
  });
  ctx.body = await listObservations({
    projectIds,
    subject: parseStringQuery({ ctx, name: 'subject' }),
    name: parseStringQuery({ ctx, name: 'name' }),
    revision: parseStringQuery({ ctx, name: 'revision' }),
    observer: parseStringQuery({ ctx, name: 'observer' }),
    from: parseDateQuery({ ctx, name: 'from' }),
    to: parseDateQuery({ ctx, name: 'to' }),
    ...parsePagination(ctx),
  });
});

observationsRouter.get(
  '/observations/:observation_id',
  async (ctx: Context) => {
    requireAuth(ctx);
    const id: string = ctx.params.observation_id;
    const observation = await getObservation({ id });
    await requireAllowed({
      ctx,
      check: {
        projectPublicId: observation.project_id,
        action: 'observations:GetObservation',
        resource: observation.srn,
      },
      notFound: observationNotFound(id),
    });
    ctx.body = observation;
  }
);

export { observationsRouter };
