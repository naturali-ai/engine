import { isJsonObject, type JsonObject } from '../json';
import { own } from './machine';
import { hasRole, type Principal } from './roles';
import type { Kind } from './types';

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

type Sending = {
  kind: Kind;
  config: JsonObject;
  type: string;
  principal: Principal;
};

/**
 * Whether a principal may send an event to a supervision. The clock is
 * nobody's: the host sends it without asking.
 */
export const authorize = (args: Sending): 'allowed' | 'forbidden' => {
  const { kind, config, type, principal } = args;
  if (!isJsonObject(principal) || !PRINCIPAL_KINDS.includes(principal.kind)) {
    return 'forbidden';
  }
  const allowed = rolesThatSend(kind, type).some((role) => {
    return hasRole({ kind, config, role, principal });
  });
  return allowed ? 'allowed' : 'forbidden';
};

/** Whether a decision may come of it: of the clock, or of who has the role. */
export const isEntitled = (args: Sending): boolean => {
  const isClock = own(args.kind.events, args.type)?.class === 'clock';
  return isClock || authorize(args) === 'allowed';
};
