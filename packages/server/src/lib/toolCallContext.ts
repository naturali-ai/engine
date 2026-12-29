import { db } from '../db';
import { resolveGenerationEndUser } from './generationAttribution';
import { withServedEndUser } from './toolCallEndUser';
import { pinCallingProject, pinServerIdentityToolContext } from './toolContext';
import { stampToolContextLayer } from './toolContextLayer';
import type { ToolCallAttribution } from './usageToolRecording';
import type { WorkAuthority } from './workAuthority';

/** The bag with the served actor stamped, when it names no session or actor. */
const withServedActorContext = async (args: {
  toolContext?: Record<string, string>;
  actorId: string | null | undefined;
  projectId: number;
}): Promise<Record<string, string> | undefined> => {
  const named = Object.keys(args.toolContext ?? {}).some((key) => {
    return ['session_id', 'actor_id'].includes(key.toLowerCase());
  });
  if (!args.actorId || named) return args.toolContext;
  const { actor } = await resolveGenerationEndUser({
    actorId: args.actorId,
    projectId: args.projectId,
  });
  if (!actor) return args.toolContext;
  return pinServerIdentityToolContext({
    toolContext: args.toolContext,
    identity: {
      actorId: actor.publicId,
      actorExternalId: actor.externalId ?? undefined,
    },
  });
};

/**
 * The bag a stored tool's call forwards: the authority's layer stamped; when
 * it names no session or actor, the actor the work serves, as
 * `withServedActor` does for a generation; then the calling project pinned.
 */
const toolCallContext = async (args: {
  toolContext: Record<string, string> | undefined;
  authority: WorkAuthority | null;
  projectId: number;
  crossProject: boolean;
}): Promise<Record<string, string> | undefined> => {
  const calling = args.crossProject
    ? await db.Project.findByPk(args.projectId, { attributes: ['publicId'] })
    : null;
  return pinCallingProject({
    toolContext: await withServedActorContext({
      toolContext: stampToolContextLayer(args),
      actorId: args.authority?.actor,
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
  args: Parameters<typeof toolCallContext>[0] & {
    attribution: ToolCallAttribution;
  }
): Promise<{
  attribution: ToolCallAttribution;
  toolContext: Record<string, string> | undefined;
}> => {
  return {
    attribution: withServedEndUser(args),
    toolContext: await toolCallContext(args),
  };
};
