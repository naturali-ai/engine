import type { JsonObject, Kind } from '@naturali/control';

import { DomainError } from '../errors';
import { identitiesOf } from './identifiedPrincipal';

type Role = Kind['roles'][string];
type Named = { type: string; id: string };

/** Without a kind of principal declared, a role takes any. */
const takesOnlyPeople = ({ principal_kind: kinds }: Role): boolean => {
  return (
    kinds?.every((kind) => {
      return kind === 'human';
    }) ?? false
  );
};

/**
 * Who observes an effect is nobody who proposes, does or arranges it, and who
 * arranges it neither does it nor proposes it unattended. Compared by who each
 * one is, so two credentials of one person do not pass for two.
 */
export const assertSeparateRoles = async (args: {
  kind: Kind;
  /** One `validateConfig` accepted: each role is a list of `{ type, id }`. */
  config: JsonObject;
}): Promise<void> => {
  const roles = Object.entries(args.kind.roles);
  const acts = roles.some(([, role]) => {
    return role.class === 'executor';
  });
  if (!acts) return;

  const bound = args.config.roles as Record<string, Named[]>;
  const holders = roles.flatMap(([name, role]) => {
    return bound[name].map((principal) => {
      return { name, role, principal };
    });
  });
  const identities = await identitiesOf(
    holders.map(({ principal }) => {
      return principal;
    })
  );
  const identitiesWith = (includes: (name: string, role: Role) => boolean) => {
    return identities.filter((_, index) => {
      return includes(holders[index].name, holders[index].role);
    });
  };
  const observers = identitiesWith((name) => {
    return args.kind.inputs.some(({ observer }) => {
      return observer === name;
    });
  });
  const others = identitiesWith((_, role) => {
    return role.class !== 'observer';
  });
  const provisioners = identitiesWith((_, role) => {
    return role.class === 'provisioner';
  });
  const unattended = identitiesWith((_, role) => {
    const isActor = role.class === 'actor' && !takesOnlyPeople(role);
    return role.class === 'executor' || isActor;
  });
  const overlap = identities.filter((identity) => {
    return (
      (observers.includes(identity) && others.includes(identity)) ||
      (provisioners.includes(identity) && unattended.includes(identity))
    );
  });
  if (overlap.length === 0) return;
  throw new DomainError(
    'SUPERVISION_ROLE_OVERLAP',
    'The config gives one identity two roles that must be of different ones.',
    { identities: [...new Set(overlap)] }
  );
};
