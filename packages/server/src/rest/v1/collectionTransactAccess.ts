import type { Context } from 'src/Context';
import { findCollectionItem } from 'src/lib/collectionItems';
import {
  atOperation,
  type AuthorizedOperation,
  type TransactOperation,
  type TransactType,
} from 'src/lib/collectionTransact';
import { admitWrite } from 'src/middleware/admission';

import {
  assertItemAllowed,
  findCollectionById,
  type ItemAccess,
  itemSrn,
} from './collectionItemAccess';

/** The action each operation's own single-item route is authorized as. */
const OPERATION_CHECKS: Record<
  TransactType,
  { action: string; access: ItemAccess }
> = {
  create: { action: 'collections:PutCollectionItem', access: 'write' },
  put: { action: 'collections:PutCollectionItem', access: 'write' },
  patch: { action: 'collections:UpdateCollectionItem', access: 'write' },
  delete: { action: 'collections:DeleteCollectionItem', access: 'write' },
  check: { action: 'collections:GetCollectionItem', access: 'read' },
};

const requireOperationAccess = async (args: {
  ctx: Context;
  operation: TransactOperation;
}): Promise<AuthorizedOperation> => {
  const { ctx, operation } = args;
  const { key, tags } = operation;
  const { collection, projectPublicId } = await findCollectionById(
    operation.collectionId
  );
  const stored = await findCollectionItem({ collection, key });
  const item = {
    ctx,
    projectPublicId,
    collectionPublicId: collection.publicId,
    key,
    // As stored and as written, the bags a single-item write is judged on.
    tagBags: [
      ...(stored ? [stored.tags] : []),
      ...(tags !== undefined || !stored ? [tags] : []),
    ],
    systemTags: stored?.system_tags,
    requestTags: tags,
  };
  const { action, access } = OPERATION_CHECKS[operation.type];
  await assertItemAllowed({ ...item, action, access });
  if (access === 'write') {
    await admitWrite({
      ctx,
      action,
      projectPublicId,
      resourceType: 'collection',
      resource: itemSrn(item),
      body: {
        ...(operation.data !== undefined && { data: operation.data }),
        ...(tags !== undefined && { tags }),
        ...(operation.expectedVersion !== null && {
          expected_version: operation.expectedVersion,
        }),
      },
    });
  }
  return { ...operation, collection, stored };
};

/**
 * Authorizes every operation of a batch before any is applied, each on its
 * item under the action of its single-item route.
 */
export const requireTransactAccess = async (args: {
  ctx: Context;
  operations: TransactOperation[];
}): Promise<AuthorizedOperation[]> => {
  const authorized: AuthorizedOperation[] = [];
  for (const operation of args.operations) {
    authorized.push(
      await atOperation(operation.index, () => {
        return requireOperationAccess({ ctx: args.ctx, operation });
      })
    );
  }
  return authorized;
};
