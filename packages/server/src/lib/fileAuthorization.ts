import type { Context } from 'src/Context';
import { pathResourceSrns } from 'src/lib/srnNames';
import { resourceTagCheck } from 'src/lib/tags';

type FileAccessRecord = {
  id: string;
  projectId: string;
  path?: string | null;
  tags?: Record<string, string> | null;
  systemTags: Record<string, string> | null | undefined;
};

const buildFileResources = (args: {
  file: Pick<FileAccessRecord, 'id' | 'projectId' | 'path'>;
}): string[] => {
  return pathResourceSrns({
    projectId: args.file.projectId,
    type: 'file',
    id: args.file.id,
    path: args.file.path,
  });
};

type FileAction =
  | 'files:GetFile'
  | 'files:DeleteFile'
  | 'files:DownloadFile'
  | 'files:UpdateFileMetadata';

/** The one check every read of a file asks: its id and path SRNs, its tags. */
export const fileAccessCheck = (args: {
  action: FileAction;
  file: FileAccessRecord;
}) => {
  return {
    projectPublicId: args.file.projectId,
    action: args.action,
    resources: buildFileResources({ file: args.file }),
    ...resourceTagCheck({
      resourceType: 'file',
      tags: args.file.tags,
      systemTags: args.file.systemTags,
    }),
  };
};

export const canAccessFile = async (args: {
  authUser: NonNullable<Context['authUser']>;
  action: FileAction;
  file: FileAccessRecord;
}): Promise<boolean> => {
  return args.authUser.isAllowed(fileAccessCheck(args));
};
