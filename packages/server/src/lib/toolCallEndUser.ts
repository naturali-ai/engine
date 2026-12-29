import { actorGroupOfWork } from './actorGroupCaps';
import { type CallSubject, resolveEndUserSubject } from './callSubject';
import { servedActorId } from './toolContext';
import type { ToolCallAttribution } from './usageToolRecording';
import type { WorkAuthority } from './workAuthority';

type ServedCall = {
  attribution: ToolCallAttribution;
  /** The call's bag, whose identity keys only the server pins. */
  toolContext: Record<string, string> | undefined;
  authority: WorkAuthority | null;
};

/**
 * Who a tool call is metered against: what its call site holds, and, when that
 * names no turn or end user, the session and actor its bag was pinned with,
 * else the actor its work serves. The tool is told the same actor
 * (`toolCallContext`), so no call serves one actor and spends as none.
 */
export const withServedEndUser = (args: ServedCall): ToolCallAttribution => {
  const { attribution, toolContext } = args;
  const { generationId, sessionId, actorId } = attribution;
  if (generationId || sessionId || actorId) return attribution;
  const pinned = {
    sessionId: toolContext?.session_id,
    actorId: servedActorId(toolContext),
  };
  if (pinned.sessionId || pinned.actorId) return { ...attribution, ...pinned };
  return { ...attribution, actorId: args.authority?.actor };
};

/** The subject of a tool call that is new work of its own. */
export const resolveToolCallSubject = async (
  args: ServedCall & { projectId: number }
): Promise<CallSubject> => {
  const { sessionId, actorId } = withServedEndUser(args);
  const { subject } = await resolveEndUserSubject({
    projectId: args.projectId,
    agent: null,
    endUser: {
      sessionId,
      actorId,
      actorGroupId: actorGroupOfWork(args.authority),
    },
  });
  return subject;
};
