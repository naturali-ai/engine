import createDebug from 'debug';

import { DomainError } from '../errors';
import {
  type CallerContext,
  createCallerContextToken,
  readCallerContext,
  readCallerContextTtl,
} from './callerContext';
import { getProjectOrThrow } from './projects';

const log = createDebug('naturali-engine:caller-context');

/** A caller context token for an existing project, from a request body. */
export const issueCallerContextToken = async (args: {
  projectId: unknown;
  context: CallerContext;
  expiresIn: number | undefined;
}) => {
  const context = readCallerContext(args.context);
  const expiresInSeconds = readCallerContextTtl(args.expiresIn);
  if (typeof args.projectId !== 'string') {
    throw new DomainError('VALIDATION_FAILED', 'project_id is required');
  }
  const project = await getProjectOrThrow(args.projectId);
  log(
    'issueCallerContextToken: project=%s keys=%o ttl=%d',
    project.publicId,
    Object.keys(context),
    expiresInSeconds
  );
  return createCallerContextToken({
    projectPublicId: project.publicId as string,
    context,
    expiresInSeconds,
  });
};
