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

type Holder = { name: string; role: Role; principal: Named };

/** Whether `other` is a role that who has `one` must not have. */
const areApart = (args: {
  one: Holder;
  other: Holder;
  observes: (name: string) => boolean;
}): boolean => {
  const { one, other, observes } = args;
  if (observes(one.name)) return other.role.class !== 'observer';
  if (one.role.class !== 'provisioner') return false;
  const isActor = other.role.class === 'actor' && !takesOnlyPeople(other.role);
  return other.role.class === 'executor' || isActor;
};

/**
 * Who observes an effect is nobody who proposes, does or arranges it, and who
 * arranges it neither does it nor proposes it unattended. Compared by who can
 * act as each, so two credentials of one person do not pass for two. It names
 * the roles and nobody: who owns a key is not the caller's to learn here.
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
  const observes = (name: string) => {
    return args.kind.inputs.some(({ observer }) => {
      return observer === name;
    });
  };
  const roleNames = holders.flatMap((one, index) => {
    const excluded = holders.some((other, position) => {
      const isSame = identities[index].some((identity) => {
        return identities[position].includes(identity);
      });
      return (
        isSame &&
        (areApart({ one, other, observes }) ||
          areApart({ one: other, other: one, observes }))
      );
    });
    return excluded ? [one.name] : [];
  });
  if (roleNames.length === 0) return;
  throw new DomainError(
    'SUPERVISION_ROLE_OVERLAP',
    'The config gives one identity two roles that must be of different ones.',
    { roles: [...new Set(roleNames)] }
  );
};
