import { isJsonObject, type JsonObject } from '../json';
import { isPrincipal } from './config';
import { own } from './machine';
import type { Kind, PrincipalKind } from './types';

/** Who sends the event, as the host's credential says and never the request. */
export type Principal = { type: string; id: string; kind: PrincipalKind };

/** The one event no kind declares: it ends the line. */
const CLOSE = 'close';

const PRINCIPAL_KINDS = ['agent', 'human', 'service'];

const rolesThatSend = (kind: Kind, type: string): string[] => {
  return Object.keys(kind.roles).filter((name) => {
    const role = kind.roles[name];
    if (type === CLOSE) return role.class === 'provisioner';
    return role.class === 'actor' && role.events?.includes(type);
  });
};

/**
 * Whether a principal may send an event to a line. The clock is nobody's: the
 * host sends it without asking.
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
  const bindings = own(config, 'roles');
  const allowed = rolesThatSend(kind, type).some((name) => {
    const kinds = kind.roles[name].principal_kind;
    if (kinds && !kinds.includes(principal.kind)) return false;
    const holders = isJsonObject(bindings) ? own(bindings, name) : undefined;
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
  });
  return allowed ? 'allowed' : 'forbidden';
};
