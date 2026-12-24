import { isJsonObject, type JsonObject } from '../json';
import { isPrincipal } from './config';
import { own } from './machine';
import type { Kind, PrincipalKind } from './types';

/** Who sends the event, as the host's credential says and never the request. */
export type Principal = { type: string; id: string; kind: PrincipalKind };

/** The one event no kind declares: it ends the supervision. */
export const CLOSE = 'close';

const PRINCIPAL_KINDS = ['agent', 'human', 'service'];

const rolesThatSend = (kind: Kind, type: string): string[] => {
  return Object.keys(kind.roles).filter((name) => {
    const role = kind.roles[name];
    if (type === CLOSE) return role.class === 'provisioner';
    return role.class === 'actor' && role.events?.includes(type);
  });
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
  const bindings = own(config, 'roles');
  const holders = isJsonObject(bindings) ? own(bindings, role) : undefined;
  return (
    Array.isArray(holders) &&
    holders.some((holder) => {
      return (
        isPrincipal(holder) &&
        isJsonObject(holder) &&
        holder.type === principal.type &&
        holder.id === principal.id
      );
    })
  );
};

/**
 * Whether a principal may send an event to a supervision. The clock is
 * nobody's: the host sends it without asking.
 */
export const authorize = (args: {
  kind: Kind;
  config: JsonObject;
  type: string;
  principal: Principal;
}): 'allowed' | 'forbidden' => {
  const { kind, config, type, principal } = args;
  if (!isJsonObject(principal) || !PRINCIPAL_KINDS.includes(principal.kind)) {
    return 'forbidden';
  }
  const allowed = rolesThatSend(kind, type).some((role) => {
    return hasRole({ kind, config, role, principal });
  });
  return allowed ? 'allowed' : 'forbidden';
};
