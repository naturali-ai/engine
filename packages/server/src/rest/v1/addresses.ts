import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import {
  type AddressBody,
  addressRecords,
  deleteAddress,
  findAddressActorId,
  findOrCreateAddress,
  getAddress,
  listAddresses,
  updateAddress,
} from 'src/lib/addresses';
import { emptyPage } from 'src/lib/pagination';
import { readsShowing } from 'src/lib/permissionCatalog';
import { projectSrn } from 'src/lib/srnNames';
import { setAuditResourceHint } from 'src/middleware/audit';

import { parsePagination, requireAuth, resolveWriteProjectId } from './helpers';
import { resolveListScope } from './listScope';
import { parseStringQuery } from './queryParams';
import { compileReadPolicy } from './readPolicy';
import { makeItemRouteAuthorizer, type ResourceAccess } from './resourceAccess';
import {
  assertServedActorItem,
  servedActor,
  servedListActor,
} from './servedActor';

const addressesRouter = new Router<Context>();

const addressItemAccess = makeItemRouteAuthorizer({
  findScope: addressRecords.findScope,
  resourceType: 'address',
  shownBy: readsShowing({ module: 'addresses', noun: 'Address' }),
  param: 'address_id',
  label: 'Address',
});

type AddressAuthorize = (args: {
  ctx: Context;
  action: string;
}) => Promise<ResourceAccess>;

/** The served actor rides on authorization: an address outside it is `404`. */
const servedAddress = (authorize: AddressAuthorize): AddressAuthorize => {
  return async (args) => {
    const access = await authorize(args);
    if (servedActor(args.ctx) !== null) {
      const id: string = args.ctx.params.address_id;
      assertServedActorItem({
        ctx: args.ctx,
        actorId: await findAddressActorId({ id }),
        notFound: () => {
          return addressRecords.notFound(id);
        },
      });
    }
    return access;
  };
};

const addressAccess = {
  authorizeRead: servedAddress(addressItemAccess.authorizeRead),
  authorizeWrite: servedAddress(addressItemAccess.authorizeWrite),
};

/** Only a link code binds an address to the actor a request serves. */
const assertLinkBinds = (args: { ctx: Context; binds: boolean }): void => {
  if (args.binds && servedActor(args.ctx) !== null) {
    throw new DomainError(
      'ADDRESS_LINK_REQUIRED',
      'A request serving an actor neither creates an address nor sets its `actor_id`: the person sends a channel link code from it.'
    );
  }
};

type UpdateBody = AddressBody['action'] & {
  display_name?: string | null;
  actor_id?: string | null;
};

type CreateBody = UpdateBody & { project_id?: string; identifier: string };

const addressBody = (body: UpdateBody): AddressBody => {
  const { display_name: displayName, actor_id: actorId, ...action } = body;
  return { displayName, actorId, action };
};

addressesRouter.get('/addresses', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds, projectPublicId } = await resolveListScope({
    ctx,
    action: 'addresses:ListAddresses',
    resourceType: 'address',
    projectSelector: 'optional',
  });
  const { where: policyWhere, hasAccess } = await compileReadPolicy({
    ctx,
    projectPublicId,
    projectIds,
    action: 'addresses:ListAddresses',
    resourceType: 'address',
  });
  ctx.body = hasAccess
    ? await listAddresses({
        projectIds,
        identifier: parseStringQuery({ ctx, name: 'identifier' }),
        actorId: servedListActor({
          ctx,
          actorId: parseStringQuery({ ctx, name: 'actor_id' }),
        }),
        policyWhere,
        ...parsePagination(ctx),
      })
    : emptyPage(parsePagination(ctx));
});

addressesRouter.post('/addresses', async (ctx: Context) => {
  requireAuth(ctx);
  assertLinkBinds({ ctx, binds: true });
  const {
    project_id: projectPublicId,
    identifier,
    ...body
  } = ctx.request.body as CreateBody;
  const projectId = await resolveWriteProjectId({
    ctx,
    projectPublicId,
    action: 'addresses:CreateAddress',
    resourceType: 'address',
  });
  const { address, created } = await findOrCreateAddress({
    ...addressBody(body),
    projectId: Number(projectId),
    identifier,
    writer: ctx.authUser,
  });
  ctx.status = created ? 201 : 200;
  ctx.body = address;
});

addressesRouter.get('/addresses/:address_id', async (ctx: Context) => {
  const { projectIds } = await addressAccess.authorizeRead({
    ctx,
    action: 'addresses:GetAddress',
  });
  ctx.body = await getAddress({ projectIds, id: ctx.params.address_id });
});

addressesRouter.patch('/addresses/:address_id', async (ctx: Context) => {
  requireAuth(ctx);
  const { projectIds } = await addressAccess.authorizeWrite({
    ctx,
    action: 'addresses:UpdateAddress',
  });
  const body = ctx.request.body as UpdateBody;
  assertLinkBinds({ ctx, binds: body.actor_id !== undefined });
  ctx.body = await updateAddress({
    ...addressBody(body),
    projectIds,
    id: ctx.params.address_id,
    writer: ctx.authUser,
  });
});

addressesRouter.delete('/addresses/:address_id', async (ctx: Context) => {
  const { projectIds, projectPublicId } = await addressAccess.authorizeWrite({
    ctx,
    action: 'addresses:DeleteAddress',
  });
  const id: string = ctx.params.address_id;
  // A `204` leaves the audit middleware no body to read the resource from.
  setAuditResourceHint(ctx, {
    projectPublicId,
    resourceSrn: projectSrn({
      projectId: projectPublicId,
      type: 'address',
      id,
    }),
    resourcePublicId: id,
  });
  await deleteAddress({ projectIds, id });
  ctx.status = 204;
});

export { addressesRouter };
