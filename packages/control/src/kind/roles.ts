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
  if (!kind.roles[role].principal_kind?.includes(principal.kind)) return false;
  return holdersOf(config, role).some(({ type, id }) => {
    return type === principal.type && id === principal.id;
  });
};

export const takesOnlyPeople = ({ principal_kind: kinds }: Role): boolean => {
  return (
    kinds?.every((kind) => {
      return kind === 'human';
    }) ?? false
  );
};

/** What a holder of each class must not have too. Each pair is asked both ways. */
const APART: Record<Role['class'], Role['class'][]> = {
  actor: [],
  executor: [],
  observer: ['actor', 'executor', 'provisioner'],
  provisioner: ['actor', 'executor'],
};

/** Who arranges may still act as a person. */
const areApart = (one: Role, other: Role): boolean => {
  const isAttended = one.class === 'provisioner' && takesOnlyPeople(other);
  return APART[one.class].includes(other.class) && !isAttended;
};

/**
 * The roles that one identity has, of those that must be of different ones: who
 * observes neither acts, does nor arranges, and who arranges neither does nor
 * proposes unattended. A kind with no executor may join them.
 */
export const overlappingRoles = (args: {
  kind: Kind;
  /** Each holder of each role, with every identity that can act as it. */
  holders: { role: string; identities: string[] }[];
}): string[] => {
  const roles = Object.entries(args.kind.roles).map(([name, role]) => {
    const held = args.holders.flatMap((holder) => {
      return holder.role === name ? holder.identities : [];
    });
    return { name, role, identities: new Set(held) };
  });
  const hasExecutor = roles.some(({ role }) => {
    return role.class === 'executor';
  });
  if (!hasExecutor) return [];
  const overlapping = roles.filter((one) => {
    return roles.some((other) => {
      return (
        (areApart(one.role, other.role) || areApart(other.role, one.role)) &&
        [...one.identities].some((identity) => {
          return other.identities.has(identity);
        })
      );
    });
  });
  return overlapping.map(({ name }) => {
    return name;
  });
};
