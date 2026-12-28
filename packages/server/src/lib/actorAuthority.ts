import { signpostsAmong } from './actorResolution';
import { servedActorId } from './toolContext';
import type {
  AuthorityCap,
  AuthorityGrant,
  CredentialTerms,
  WorkAuthority,
} from './workAuthority';
import { parseWorkAuthority } from './workAuthority';

/**
 * The actors an authority is checked against, each as the actor its id names
 * now: an authority stored or held in memory while its actor was joined into
 * another decides access on the one that stays. `principal` and `actsFor` are
 * who started the work, a record, and keep the id they were written with.
 */

const grantActor = (grant: AuthorityGrant): string[] => {
  return grant.holder === 'resource' && grant.actor ? [grant.actor] : [];
};

const capActors = (cap: AuthorityCap): string[] => {
  if (cap.kind === 'grant') return grantActor(cap.grant);
  return 'actor' in cap ? [cap.actor] : [];
};

type Resolve = (id: string) => string;

const grantUnder = (args: {
  grant: AuthorityGrant;
  resolve: Resolve;
}): AuthorityGrant => {
  const { grant, resolve } = args;
  return grant.holder === 'resource' && grant.actor
    ? { ...grant, actor: resolve(grant.actor) }
    : grant;
};

const capUnder = (args: {
  cap: AuthorityCap;
  resolve: Resolve;
}): AuthorityCap => {
  const { cap, resolve } = args;
  if (cap.kind === 'grant') {
    return { ...cap, grant: grantUnder({ grant: cap.grant, resolve }) };
  }
  return 'actor' in cap ? { ...cap, actor: resolve(cap.actor) } : cap;
};

/** `terms`, and the actor served beside them, on the actors they name now. */
export const onCurrentActors = async <
  T extends Pick<CredentialTerms, 'grant' | 'caps'>,
>(args: {
  terms: T;
  actor: string | null;
}): Promise<{ terms: T; actor: string | null }> => {
  const { terms, actor } = args;
  const signposts = await signpostsAmong([
    ...grantActor(terms.grant),
    ...terms.caps.flatMap(capActors),
    ...(actor ? [actor] : []),
  ]);
  if (signposts.size === 0) return args;
  const resolve: Resolve = (id) => {
    return signposts.get(id)?.id ?? id;
  };
  return {
    terms: {
      ...terms,
      grant: grantUnder({ grant: terms.grant, resolve }),
      caps: terms.caps.map((cap) => {
        return capUnder({ cap, resolve });
      }),
    },
    actor: actor && resolve(actor),
  };
};

/** An authority on the actors it names now. */
export const currentAuthority = async (
  authority: WorkAuthority
): Promise<WorkAuthority> => {
  const { terms, actor } = await onCurrentActors({
    terms: authority,
    actor: authority.actor,
  });
  return { ...terms, actor };
};

/**
 * A bag the server pinned an actor into, for the actor that id names now; any
 * other bag as it is.
 */
export const currentToolContext = async (
  bag: Record<string, string>
): Promise<Record<string, string>> => {
  const actor = servedActorId(bag);
  const current = actor && (await signpostsAmong([actor])).get(actor);
  if (!current) return bag;
  // Its external id names the person too: the one that stays may have none.
  const { actor_external_id: _joined, ...rest } = bag;
  return {
    ...rest,
    actor_id: current.id,
    ...(current.externalId ? { actor_external_id: current.externalId } : {}),
  };
};

/** Whether the actor a bag was pinned with is still its own. */
export const servesCurrentActor = async (
  bag: Record<string, string> | null | undefined
): Promise<boolean> => {
  const actor = servedActorId(bag ?? undefined);
  return !actor || (await signpostsAmong([actor])).size === 0;
};

/**
 * The one reader of a stored authority that work is to run under
 * (`tests/harness/actorResolution.test.mjs`); null when it does not read.
 */
export const readWorkAuthority = async (
  value: unknown
): Promise<WorkAuthority | null> => {
  const authority = parseWorkAuthority(value);
  return authority && currentAuthority(authority);
};
