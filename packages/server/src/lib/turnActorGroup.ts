import { actorGroupOf } from './actorGroupCaps';
import { withActorGroup } from './actorGroupContext';
import { resolveGenerationEndUser } from './generationAttribution';
import type { WorkAuthority } from './workAuthority';

type Turn = {
  sessionId?: string;
  actorId?: string;
  authority: WorkAuthority | null;
};

const mayNameActor = (args: Turn): boolean => {
  return Boolean(
    args.sessionId || args.actorId || actorGroupOf(args.authority?.caps)
  );
};

/** A turn naming no actor stays under the one its chain began with. */
const withTurnActor = (args: {
  authority: WorkAuthority | null;
  actor: string | null;
}): WorkAuthority | null => {
  const { authority, actor } = args;
  return authority && actor ? { ...authority, turnActor: actor } : authority;
};

/**
 * A turn acts in the group its session or its authority names, held to the
 * group's policies and refused unless its actor is a member; the subscription
 * it is held to is the group's, else its actor's.
 */
export const withTurnActorGroup = async <T extends Turn>(
  args: T
): Promise<T> => {
  if (!mayNameActor(args)) return args;
  const end = await resolveGenerationEndUser(args);
  const actor = end.actor?.publicId ?? null;
  const authority = await withActorGroup({
    authority: args.authority,
    sessionGroup: end.session?.actorGroupId ?? null,
    actor,
  });
  return { ...args, authority: withTurnActor({ authority, actor }) };
};
