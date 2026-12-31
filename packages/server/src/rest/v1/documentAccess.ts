import type { Context } from 'src/Context';
import { notFound } from 'src/errors';
import { fetchDocumentWithContext } from 'src/lib/documentLoaders';
import { mapDocument } from 'src/lib/documentMapper';
import { readsShowing } from 'src/lib/permissionCatalog';
import { pathResourceSrns } from 'src/lib/srnNames';
import { resourceTagCheck } from 'src/lib/tags';

import { assertDocumentReachable } from './documentPins';
import { type ProjectOwned, requireAuth } from './helpers';
import { readRefusal, resourceRefusal } from './resourceAccess';
import { assertServedContent } from './servedContent';

type GatedDocument = {
  id: string;
  path?: string;
  tags?: Record<string, string>;
  system_tags: Record<string, string> | undefined;
} & ProjectOwned;

const DOCUMENT_READS = readsShowing({ module: 'documents', noun: 'Document' });

/**
 * The one check of `action` on a document. `refusal` states how a denial
 * answers: `read` as an unknown document unless the caller sees it elsewhere,
 * `stated` as the by-id routes answer.
 */
const gateDocument = async (args: {
  ctx: Context;
  doc: GatedDocument;
  action: string;
  refusal: 'read' | 'stated';
}): Promise<void> => {
  const { ctx, doc, action } = args;
  requireAuth(ctx);
  const documentNotFound = notFound({ noun: 'Document', id: doc.id });
  // Every by-id route passes here, so none can act outside the pin or the
  // actor the request serves.
  assertDocumentReachable(ctx)(doc);
  await assertServedContent({
    ctx,
    path: doc.path,
    notFound: () => {
      return documentNotFound;
    },
  });
  const resources = pathResourceSrns({
    projectId: doc.project_id!,
    type: 'document',
    id: doc.id,
    path: doc.path,
  });
  const tagCheck = resourceTagCheck({
    resourceType: 'document',
    tags: doc.tags,
    systemTags: doc.system_tags,
  });
  const check = {
    projectPublicId: doc.project_id!,
    action,
    resource: resources[0],
  };
  const allowed = await ctx.authUser.isAllowed({
    projectPublicId: check.projectPublicId,
    action,
    resources,
    ...tagCheck,
  });
  if (allowed) return;
  if (args.refusal === 'read') {
    throw await readRefusal({
      ctx,
      ...check,
      notFound: documentNotFound,
      context: tagCheck.context,
      systemTagBags: tagCheck.systemTagBags,
      shownBy: DOCUMENT_READS,
    });
  }
  throw await resourceRefusal({ ctx, ...check, notFound: documentNotFound });
};

export const assertDocumentPermission = (
  ctx: Context,
  doc: GatedDocument,
  action: string
): Promise<void> => {
  return gateDocument({ ctx, doc, action, refusal: 'stated' });
};

/**
 * A document the caller names to scope a read, judged as its own
 * `GET /documents/{document_id}`; one they may not read answers as unknown.
 */
export const assertNamedDocumentReadable = async (args: {
  ctx: Context;
  documentId: string;
}): Promise<void> => {
  const row = await fetchDocumentWithContext(args.documentId);
  if (!row) throw notFound({ noun: 'Document', id: args.documentId });
  await gateDocument({
    ctx: args.ctx,
    doc: mapDocument(row),
    action: 'documents:GetDocument',
    refusal: 'read',
  });
};
