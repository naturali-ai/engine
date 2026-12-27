import { isJsonObject, type JsonObject, type JsonValue } from '../json';
import { own } from './machine';
import type { Kind, PrincipalKind, Role } from './types';

/** Who a config gives a role to. */
export type Holder = { type: string; id: string };

/** Who sends the event, as the host's credential says and never the request. */
export type Principal = Holder & { kind: PrincipalKind };

/** Exactly these two, and neither is empty. */
export const isHolder = (value: JsonValue): value is Holder => {
  return (
    isJsonObject(value) &&
    Object.keys(value).length === 2 &&
    [own(value, 'type'), own(value, 'id')].every((part) => {
      return typeof part === 'string' && part !== '';
    })
  );
};

export const holdersOf = (config: JsonObject, role: string): Holder[] => {
  const bindings = own(config, 'roles');
  const holders = isJsonObject(bindings) ? own(bindings, role) : undefined;
  return Array.isArray(holders) ? holders.filter(isHolder) : [];
};

/** Whether the config binds the role to this principal, of a kind it takes. */
export const hasRole = (args: {
  kind: Kind;
  config: JsonObject;
  role: string;
  principal: Principal;
}): boolean => {
  const { kind, config, role, principal } = args;
  const kinds = kind.roles[role].principal_kind;
  if (kinds && !kinds.includes(principal.kind)) return false;
  return holdersOf(config, role).some(({ type, id }) => {
    return type === principal.type && id === principal.id;
  });
};

/** Without a kind of principal declared, a role takes any. */
export const takesOnlyPeople = ({ principal_kind: kinds }: Role): boolean => {
  return (
    kinds?.every((kind) => {
      return kind === 'human';
    }) ?? false
  );
};

/** Whether who has the role `one` must not have `other`. */
const areApart = (one: Role, other: Role): boolean => {
  if (one.class === 'observer') return other.class !== 'observer';
  if (one.class !== 'provisioner') return false;
  const isUnattended = other.class === 'actor' && !takesOnlyPeople(other);
  return other.class === 'executor' || isUnattended;
};

/**
 * The roles that one identity has, of those that must be of different ones: who
 * observes neither acts, does nor arranges, and who arranges neither does nor
 * proposes unattended. A kind that does nothing may join them.
 */
export const overlappingRoles = (args: {
  kind: Kind;
  /** Each holder of each role, with every identity that can act as it. */
  holders: { role: string; identities: string[] }[];
}): string[] => {
  const { kind, holders } = args;
  const roles = Object.values(kind.roles);
  if (
    !roles.some((role) => {
      return role.class === 'executor';
    })
  ) {
    return [];
  }
  const overlapping = holders.filter((one) => {
    return holders.some((other) => {
      const [role, otherRole] = [kind.roles[one.role], kind.roles[other.role]];
      return (
        (areApart(role, otherRole) || areApart(otherRole, role)) &&
        one.identities.some((identity) => {
          return other.identities.includes(identity);
        })
      );
    });
  });
  const names = overlapping.map(({ role }) => {
    return role;
  });
  return [...new Set(names)];
};
