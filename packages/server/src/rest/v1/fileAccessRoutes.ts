import type { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { notFound } from 'src/errors';
import {
  deleteFile,
  downloadFile,
  getFile,
  updateFileMetadata,
} from 'src/lib/files';
import { getFileTags, updateFileTags } from 'src/lib/fileTags';
import { readNullableMetadataBag } from 'src/lib/metadataBag';
import { readsShowing } from 'src/lib/permissionCatalog';

import { db } from '../../db';
import { fileAccessCheck } from '../../lib/fileAuthorization';
import { verifyFileDownloadToken } from '../../lib/fileDownloadToken';
import { type AuthenticatedContext, requireAuth } from './helpers';
import { requestPathWrite } from './pathWriteAccess';
import { parseStringQuery } from './queryParams';
import { readRefusal, resourceRefusal } from './resourceAccess';
import { assertServedContent } from './servedContent';
import { registerTagRoutes, type TagAccess } from './tagRoutes';

const collectStreamToBuffer = async (args: {
  stream: AsyncIterable<unknown>;
}) => {
  const chunks: Buffer[] = [];
  for await (const chunk of args.stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks);
};

const fileNotFound = (ctx: Context) => {
  return notFound({ noun: 'File', id: ctx.params.file_id });
};

const ensureFileExists = async (args: { ctx: Context }) => {
  const file = await getFile({ id: args.ctx.params.file_id });
  if (!file) {
    throw fileNotFound(args.ctx);
  }

  return file;
};

const FILE_READS = readsShowing({ module: 'files', noun: 'File' });

/**
 * How a denial of each by-id action answers: `read` as an unknown file unless
 * the caller sees it elsewhere, `stated` as a write does.
 */
const FILE_REFUSALS = {
  'files:GetFile': 'read',
  'files:DownloadFile': 'read',
  'files:UpdateFileMetadata': 'stated',
  'files:DeleteFile': 'stated',
} as const satisfies Record<string, 'read' | 'stated'>;

const ensureAllowed = async (args: {
  // Narrowed: every caller runs `requireAuth` first, and the type says so.
  ctx: AuthenticatedContext;
  action: keyof typeof FILE_REFUSALS;
  file: {
    id: string;
    project_id?: string | null;
    path?: string | null;
    tags?: Record<string, string> | null;
    system_tags: Record<string, string> | undefined;
  };
}): Promise<void> => {
  await assertServedContent({
    ctx: args.ctx,
    path: args.file.path,
    notFound: () => {
      return fileNotFound(args.ctx);
    },
  });
  const check = fileAccessCheck({
    action: args.action,
    file: {
      id: args.file.id,
      projectId: args.file.project_id!,
      path: args.file.path,
      tags: args.file.tags,
      systemTags: args.file.system_tags,
    },
  });
  if (await args.ctx.authUser.isAllowed(check)) return;
  const [resource, ...aliases] = check.resources;
  const refusal = {
    ctx: args.ctx,
    projectPublicId: check.projectPublicId,
    notFound: fileNotFound(args.ctx),
    action: check.action,
    resource,
  };
  if (FILE_REFUSALS[args.action] === 'read') {
    throw await readRefusal({
      ...refusal,
      aliases,
      context: check.context,
      systemTagBags: check.systemTagBags,
      shownBy: FILE_READS,
    });
  }
  throw await resourceRefusal(refusal);
};

const registerGetFileRoute = (args: { filesRouter: Router<Context> }) => {
  args.filesRouter.get('/files/:file_id', async (ctx: Context) => {
    requireAuth(ctx);

    const file = await ensureFileExists({ ctx });

    await ensureAllowed({ ctx, action: 'files:GetFile', file });
    ctx.body = file;
  });
};

const registerDeleteFileRoute = (args: { filesRouter: Router<Context> }) => {
  args.filesRouter.delete('/files/:file_id', async (ctx: Context) => {
    requireAuth(ctx);

    const file = await db.File.findOne({
      where: { publicId: ctx.params.file_id },
      include: [{ model: db.Project, as: 'project' }],
    });
    if (!file) {
      throw fileNotFound(ctx);
    }

    await ensureAllowed({
      ctx,
      action: 'files:DeleteFile',
      file: {
        id: file.publicId,
        project_id: file.project!.publicId,
        path: (file as { path?: string | null }).path,
        tags: file.tags,
        system_tags: file.systemTags ?? undefined,
      },
    });

    const result = await deleteFile({ id: ctx.params.file_id });
    if (result === null) {
      throw fileNotFound(ctx);
    }

    ctx.status = 204;
  });
};

const hasValidDownloadToken = (ctx: Context): boolean => {
  const token = parseStringQuery({ ctx, name: 'token' });
  return (
    typeof token === 'string' &&
    verifyFileDownloadToken({ token, fileId: ctx.params.file_id })
  );
};

/**
 * A valid signed download token authorizes this one file without a naturali engine
 * session — used by ingestion-rule converters (see fileDownloadToken.ts).
 * Otherwise falls back to the normal authenticated + policy-checked path.
 */
const ensureDownloadAuthorized = async (args: {
  ctx: Context;
  tokenValid: boolean;
}) => {
  if (args.tokenValid) {
    return ensureFileExists({ ctx: args.ctx });
  }

  requireAuth(args.ctx);

  const file = await ensureFileExists({ ctx: args.ctx });

  await ensureAllowed({
    ctx: args.ctx,
    action: 'files:DownloadFile',
    file,
  });
  return file;
};

const registerDownloadRoutes = (args: { filesRouter: Router<Context> }) => {
  args.filesRouter.get('/files/:file_id/download', async (ctx: Context) => {
    await ensureDownloadAuthorized({
      ctx,
      tokenValid: hasValidDownloadToken(ctx),
    });

    const result = await downloadFile({ id: ctx.params.file_id });
    if (!result) {
      throw notFound({ noun: 'File', id: ctx.params.file_id });
    }

    ctx.set('Content-Type', result.contentType ?? 'application/octet-stream');
    if (result.filename) {
      ctx.set(
        'Content-Disposition',
        `attachment; filename="${result.filename}"`
      );
    }
    if (result.size != null) {
      ctx.set('Content-Length', String(result.size));
    }
    ctx.body = result.stream;
  });

  args.filesRouter.get(
    '/files/:file_id/download/base64',
    async (ctx: Context) => {
      requireAuth(ctx);

      const file = await ensureFileExists({ ctx });

      await ensureAllowed({
        ctx,
        action: 'files:DownloadFile',
        file,
      });
      const result = await downloadFile({ id: ctx.params.file_id });
      if (!result) {
        throw notFound({ noun: 'File', id: ctx.params.file_id });
      }

      const buffer = await collectStreamToBuffer({ stream: result.stream });
      ctx.body = {
        content: buffer.toString('base64'),
        filename: result.filename,
        content_type: result.contentType,
        size: result.size,
      };
    }
  );
};

const registerMetadataRoutes = (args: { filesRouter: Router<Context> }) => {
  args.filesRouter.patch('/files/:file_id/metadata', async (ctx: Context) => {
    requireAuth(ctx);

    const file = await ensureFileExists({ ctx });

    await ensureAllowed({
      ctx,
      action: 'files:UpdateFileMetadata',
      file,
    });
    const body = ctx.request.body as {
      metadata?: unknown;
      prefix?: string;
      filename?: string;
      expires_at?: unknown;
      delete_after?: unknown;
    };
    ctx.body = await updateFileMetadata({
      id: ctx.params.file_id,
      metadata: readNullableMetadataBag(body.metadata),
      prefix: body.prefix,
      filename: body.filename,
      pathWrite: requestPathWrite(ctx, 'files:UpdateFileMetadata'),
      expiresAt: body.expires_at,
      deleteAfter: body.delete_after,
    });
  });

  const resolveFile = async (resolveArgs: {
    ctx: AuthenticatedContext;
    access: TagAccess;
  }) => {
    const file = await ensureFileExists({ ctx: resolveArgs.ctx });
    await ensureAllowed({
      ctx: resolveArgs.ctx,
      action:
        resolveArgs.access === 'read'
          ? 'files:GetFile'
          : 'files:UpdateFileMetadata',
      file,
    });
    return file;
  };

  registerTagRoutes({
    router: args.filesRouter,
    path: '/files/:file_id/tags',
    resolve: resolveFile,
    readTags: ({ resource }) => {
      return getFileTags({ id: resource.id });
    },
    writeTags: ({ resource, tags, merge }) => {
      return updateFileTags({ id: resource.id, tags, merge });
    },
    systemTags: {
      action: 'files:UpdateFileSystemTags',
      target: ({ resource }) => {
        return { type: 'file', publicId: resource.id };
      },
    },
  });
};

export const registerFileAccessRoutes = (args: {
  filesRouter: Router<Context>;
}) => {
  registerGetFileRoute(args);
  registerDeleteFileRoute(args);
  registerDownloadRoutes(args);
  registerMetadataRoutes(args);
};
