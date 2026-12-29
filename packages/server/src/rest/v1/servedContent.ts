import type { Context } from 'src/Context';
import type { DomainError } from 'src/errors';
import {
  type ContentReader,
  contentReader,
  readerReachesPath,
} from 'src/lib/systemPathOwner';

import { servedActor } from './servedActor';

/** Whom the request reads stored files and documents for. */
export const servedReader = (ctx: Context): ContentReader => {
  return contentReader(servedActor(ctx));
};

/**
 * Refuses a stored file or document the engine wrote for another actor, or for
 * none, as if it did not exist when the request serves an actor.
 */
export const assertServedContent = async (args: {
  ctx: Context;
  path: string | null | undefined;
  notFound: () => DomainError;
}): Promise<void> => {
  const reader = servedReader(args.ctx);
  if (await readerReachesPath({ reader, path: args.path })) return;
  throw args.notFound();
};
