import { db } from '../db';
import { resolveGenerationEndUser } from './generationAttribution';
import { withServedEndUser } from './toolCallEndUser';
import {
  pinCallingProject,
  pinServerIdentityToolContext,
  type ServerToolContextIdentity,
} from './toolContext';
import { stampToolContextLayer } from './toolContextLayer';
import type { ToolCallAttribution } from './usageToolRecording';
import type { WorkAuthority } from './workAuthority';

type ServedEndUser = { sessionId?: string; actorId?: string };

const namesEndUser = (toolContext?: Record<string, string>): boolean => {
  return Object.keys(toolContext ?? {}).some((key) => {
    return ['session_id', 'actor_id'].includes(key.toLowerCase());
  });
};

/** The identity keys of the end user, as resolved in `projectId`. */
const servedIdentity = async (args: {
  endUser: ServedEndUser;
  projectId: number;
}): Promise<ServerToolContextIdentity | null> => {
  const { actor, session } = await resolveGenerationEndUser({
    ...args.endUser,
    projectId: args.projectId,
  });
  if (!actor && !session) return null;
  return {
    sessionId: session ? args.endUser.sessionId : undefined,
    actorId: actor?.publicId,
    actorExternalId: actor?.externalId ?? undefined,
  };
};

/** The bag with the served end user stamped, when it names no session or actor. */
const withServedActorContext = async (args: {
  toolContext?: Record<string, string>;
  endUser: ServedEndUser;
  projectId: number;
}): Promise<Record<string, string> | undefined> => {
  const { sessionId, actorId } = args.endUser;
  if ((!sessionId && !actorId) || namesEndUser(args.toolContext)) {
    return args.toolContext;
  }
  const identity = await servedIdentity(args);
  if (!identity) return args.toolContext;
  return pinServerIdentityToolContext({
    toolContext: args.toolContext,
    identity,
  });
};

/**
 * The bag a stored tool's call forwards: the authority's layer stamped; when
 * it names no session or actor, the end user the call is metered against
 * (`endUser`), as `withServedActor` does for a generation; then the calling
 * project pinned.
 */
const toolCallContext = async (args: {
  toolContext: Record<string, string> | undefined;
  authority: WorkAuthority | null;
  endUser: ServedEndUser;
  projectId: number;
  crossProject: boolean;
}): Promise<Record<string, string> | undefined> => {
  const calling = args.crossProject
    ? await db.Project.findByPk(args.projectId, { attributes: ['publicId'] })
    : null;
  return pinCallingProject({
    toolContext: await withServedActorContext({
      toolContext: stampToolContextLayer(args),
      endUser: args.endUser,
      projectId: args.projectId,
    }),
    callingProjectPublicId: calling?.publicId ?? null,
  });
};

/**
 * Whom a call serves, answered once for both that ask: the bag its tool is
 * sent and the attribution it is metered, gated and charged by.
 */
export const serveToolCall = async (
  args: Omit<Parameters<typeof toolCallContext>[0], 'endUser'> & {
    attribution: ToolCallAttribution;
  }
): Promise<{
  attribution: ToolCallAttribution;
  toolContext: Record<string, string> | undefined;
}> => {
  const attribution = withServedEndUser(args);
  const endUser = {
    sessionId: attribution.sessionId ?? undefined,
    actorId: attribution.actorId ?? args.authority?.actor ?? undefined,
  };
  return {
    attribution,
    toolContext: await toolCallContext({ ...args, endUser }),
  };
};
