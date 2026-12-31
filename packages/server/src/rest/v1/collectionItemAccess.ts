import type { Context } from 'src/Context';
import { notFound } from 'src/errors';
import {
  findCollectionItem,
  type MappedCollectionItem,
} from 'src/lib/collectionItems';
import { type CollectionRow, collections } from 'src/lib/collections';
import { readsShowing } from 'src/lib/permissionCatalog';
import { projectSrn } from 'src/lib/srnNames';
import { buildRequestTagContext, resourceTagCheck } from 'src/lib/tags';

import { requireAuth } from './helpers';
import { compileReadPolicy } from './readPolicy';
import {
  makeItemRouteAuthorizer,
  readRefusal,
  resourceRefusal,
} from './resourceAccess';

export type ItemAccess = 'read' | 'write';

type TagBag = Record<string, string> | null | undefined;

const ITEM_READS = readsShowing({
  module: 'collections',
  noun: 'CollectionItem',
});

export const collectionAccess = makeItemRouteAuthorizer({
  findScope: collections.findScope,
  resourceType: 'collection',
  param: 'collection_id',
  label: 'Collection',
  owner: 'nobody',
  shownBy: readsShowing({ module: 'collections', noun: 'Collection' }),
});

export const itemSrn = (args: {
  projectPublicId: string;
  collectionPublicId: string;
  key: string;
}): string => {
  return projectSrn({
    projectId: args.projectPublicId,
    parent: { type: 'collection', id: args.collectionPublicId },
    type: 'collection_item',
    id: args.key,
  });
};

/**
 * The item gate: `action` against
 * `srn:project/<project>/collection/<collection>/collection_item/<key>`, once
 * per tag bag the write touches, so a `iam:ResourceTag/<key>` condition
 * judges both the item as stored and the item as written — a caller cannot
 * move an item into or out of a scope it does not hold. A grant or `Deny` on
 * the collection reaches the item by ancestry.
 */
export const assertItemAllowed = async (args: {
  ctx: Context;
  projectPublicId: string;
  collectionPublicId: string;
  action: string;
  access: ItemAccess;
  key: string;
  tagBags: TagBag[];
  /** The stored item's system tags; no write changes them. */
  systemTags: TagBag;
  /**
   * The tags this one write carries, where a request makes several: they are
   * read as `iam:RequestTag/<key>` by its check alone.
   */
  requestTags?: TagBag;
}): Promise<void> => {
  requireAuth(args.ctx);
  const itemNotFound = notFound({ noun: 'Item', id: args.key });
  const bags = args.tagBags.length > 0 ? args.tagBags : [null];
  const resource = itemSrn(args);
  for (const tags of bags) {
    const { context: tagContext, systemTagBags } = resourceTagCheck({
      resourceType: 'collection_item',
      tags,
      systemTags: args.systemTags,
    });
    const context = {
      ...buildRequestTagContext(args.requestTags ?? {}),
      ...tagContext,
    };
    const allowed = await args.ctx.authUser.isAllowed({
      projectPublicId: args.projectPublicId,
      action: args.action,
      resource,
      context,
      systemTagBags,
    });
    if (allowed) continue;
    if (args.access === 'read') {
      throw await readRefusal({
        ctx: args.ctx,
        projectPublicId: args.projectPublicId,
        notFound: itemNotFound,
        action: args.action,
        resource,
        aliases: [],
        context,
        systemTagBags,
        shownBy: ITEM_READS,
      });
    }
    throw await resourceRefusal({
      ctx: args.ctx,
      projectPublicId: args.projectPublicId,
      notFound: itemNotFound,
      action: args.action,
      resource,
    });
  }
};

/** A collection by its public id, read before any check: its row and project. */
export const findCollectionById = async (
  id: string
): Promise<{ collection: CollectionRow; projectPublicId: string }> => {
  const scope = await collections.findScope({ id });
  if (!scope) throw notFound({ noun: 'Collection', id });
  const collection = await collections.getByPublicId({
    id,
    projectIds: [scope.projectId],
  });
  return { collection, projectPublicId: scope.projectPublicId };
};

/**
 * The item gate on the item a route names, stored or not, before its absence
 * is told. `tagBags` takes the stored item.
 */
export const requireItemAccess = async (args: {
  ctx: Context;
  action: string;
  access: ItemAccess;
  tagBags: (item: MappedCollectionItem | null) => TagBag[];
}): Promise<{
  collection: CollectionRow;
  projectPublicId: string;
  item: MappedCollectionItem | null;
}> => {
  const { collection, projectPublicId } = await findCollectionById(
    args.ctx.params.collection_id
  );
  const key: string = args.ctx.params.key;
  const item = await findCollectionItem({ collection, key });
  await assertItemAllowed({
    ctx: args.ctx,
    projectPublicId,
    collectionPublicId: collection.publicId,
    action: args.action,
    access: args.access,
    key,
    tagBags: args.tagBags(item),
    systemTags: item?.system_tags,
  });
  return { collection, projectPublicId, item };
};

/**
 * The item gate for a route on one existing item, plus the bag a write would
 * leave on it. Answers `404` for an item the collection does not hold.
 */
export const requireCollectionItem = async (args: {
  ctx: Context;
  action: string;
  access: ItemAccess;
  /** The bag the write leaves, when it sets one. */
  nextTags?: Record<string, string> | null;
}) => {
  const { collection, projectPublicId, item } = await requireItemAccess({
    ...args,
    tagBags: (stored) => {
      if (!stored) return [null];
      return args.nextTags === undefined
        ? [stored.tags]
        : [stored.tags, args.nextTags];
    },
  });
  if (!item) {
    throw notFound({ noun: 'Item', id: args.ctx.params.key });
  }
  return { collection, projectPublicId, item };
};

/**
 * A listing's collection and compiled item clause, which decides each item as
 * its by-key read does. With no item reachable, the collection gate answers
 * the refusal; a caller it allows gets an empty page (`policyWhere: null`).
 */
export const requireItemListing = async (args: {
  ctx: Context;
  action: string;
}): Promise<{
  collection: CollectionRow;
  policyWhere: Record<string, unknown> | null;
}> => {
  const { collection, projectPublicId } = await findCollectionById(
    args.ctx.params.collection_id
  );
  requireAuth(args.ctx);
  const { where, hasAccess } = await compileReadPolicy({
    ctx: args.ctx,
    projectPublicId,
    projectIds: undefined,
    action: args.action,
    resourceType: 'collection_item',
    parent: { id: collection.publicId, tags: null, systemTags: null },
  });
  if (hasAccess) return { collection, policyWhere: where };
  await collectionAccess.authorizeRead(args);
  return { collection, policyWhere: null };
};
