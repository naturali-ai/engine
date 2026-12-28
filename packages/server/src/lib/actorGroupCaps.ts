import type { AuthorityCap, WorkAuthority } from './workAuthority';

/** The group a call acts in and the member it acts for, by public id. */
export type ActorGroupContext = { group: string; actor: string };

type ActorGroupCap = Extract<AuthorityCap, { kind: 'actor_group' }>;

export const actorGroupCap = (context: ActorGroupContext): ActorGroupCap => {
  return {
    kind: 'actor_group',
    group: context.group,
    actor: context.actor,
  };
};

/**
 * The caps that name the group work acts in. They stay on work whose grant
 * another replaces, since the group is its context, not its credential's.
 */
export const actorGroupCaps = (
  caps: readonly AuthorityCap[] | undefined
): ActorGroupCap[] => {
  return (caps ?? []).filter((cap) => {
    return cap.kind === 'actor_group';
  });
};

/** The group these caps act in, or null for none. */
export const actorGroupOf = (
  caps: readonly AuthorityCap[] | undefined
): ActorGroupContext | null => {
  return actorGroupCaps(caps)[0] ?? null;
};

/** The group work under `authority` acts in, by public id, or null for none. */
export const actorGroupOfWork = (
  authority: WorkAuthority | null
): string | null => {
  return actorGroupOf(authority?.caps)?.group ?? null;
};
