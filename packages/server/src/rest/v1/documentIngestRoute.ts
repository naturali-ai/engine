import type { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { type DomainError, notFound } from 'src/errors';
import {
  findIngestSource,
  ingestedDocumentPath,
  type IngestSource,
} from 'src/lib/documentIngestPath';
import { enqueueDocumentIngestion } from 'src/lib/documents';
import { fileAccessCheck } from 'src/lib/fileAuthorization';
import { readsShowing } from 'src/lib/permissionCatalog';
import { readTagBag } from 'src/lib/tags';
import { captureAuthority } from 'src/lib/workAuthority';

import {
  type AuthenticatedContext,
  requireAuth,
  resolveWriteProjectPublicId,
} from './helpers';
import { resolvePathWriteProjectId } from './pathWriteAccess';
import { readRefusal } from './resourceAccess';
import { servedReader } from './servedContent';
import { declareBodyTags } from './tagRoutes';

const FILE_READS = readsShowing({ module: 'files', noun: 'File' });

/**
 * The refusal of reading the source's bytes, as `files:DownloadFile` judges
 * it, or `null` when the caller may. A file the caller sees nowhere answers as
 * an unknown one.
 */
const sourceReadRefusal = async (args: {
  ctx: AuthenticatedContext;
  source: IngestSource;
}): Promise<DomainError | null> => {
  const file = args.source;
  const check = fileAccessCheck({ action: 'files:DownloadFile', file });
  if (await args.ctx.authUser.isAllowed(check)) return null;
  const [resource, ...aliases] = check.resources;
  return readRefusal({
    ctx: args.ctx,
    projectPublicId: check.projectPublicId,
    notFound: notFound({ noun: 'File', id: file.id, code: 'FILE_NOT_FOUND' }),
    action: check.action,
    resource,
    aliases,
    context: check.context,
    systemTagBags: check.systemTagBags,
    shownBy: FILE_READS,
  });
};

/**
 * `POST /documents/ingest`: files a document converted from a stored file the
 * caller may download, authorized on the path it files it at.
 */
export const registerDocumentIngestRoute = (args: {
  documentsRouter: Router<Context>;
}) => {
  args.documentsRouter.post('/documents/ingest', async (ctx: Context) => {
    declareBodyTags(ctx);
    requireAuth(ctx);
    const body = ctx.request.body as {
      file_id: string;
      project_id?: string;
      path_prefix?: string;
      tags?: unknown;
      chunk_strategy?: 'page' | 'whole' | 'size';
      chunk_size?: number;
      chunk_overlap?: number;
      session_id?: string;
      actor_id?: string;
    };

    // Background by default; ?wait=true blocks and returns 201.
    const wait = ctx.query['wait'] === 'true';

    // The source is looked up only in the target project, so a file elsewhere
    // is judged as no file at all; one the caller may not read goes the same
    // way, so the answer cannot tell the two apart.
    const source = await findIngestSource({
      fileId: body.file_id,
      projectPublicId: resolveWriteProjectPublicId({
        ctx,
        projectPublicId: body.project_id,
      }),
      reader: servedReader(ctx),
    });
    const refusal = source && (await sourceReadRefusal({ ctx, source }));
    const readable = refusal ? null : source;
    const targetProjectId = await resolvePathWriteProjectId({
      ctx,
      projectPublicId: body.project_id,
      action: 'documents:IngestDocument',
      resourceType: 'document',
      key: () => {
        return readable === null
          ? null
          : ingestedDocumentPath({
              pathPrefix: body.path_prefix,
              filename: readable.filename,
            });
      },
    });
    if (refusal) throw refusal;
    const result = await enqueueDocumentIngestion({
      authority: captureAuthority({ authUser: ctx.authUser }),
      fileId: body.file_id,
      projectId: Number(targetProjectId),
      pathPrefix: body.path_prefix,
      tags: readTagBag(body.tags),
      chunkStrategy: body.chunk_strategy,
      chunkSize: body.chunk_size,
      chunkOverlap: body.chunk_overlap,
      wait,
      endUser: { sessionId: body.session_id, actorId: body.actor_id },
    });

    ctx.status = wait ? 201 : 202;
    ctx.body = result;
  });
};
