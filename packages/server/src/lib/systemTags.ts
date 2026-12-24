import createDebug from 'debug';

import { DomainError } from '../errors';
import { assertTagBagLimits, type SystemTags } from './tags';

declare const operatorGranted: unique symbol;

/**
 * The operator keys a create or update body carried, past the unrestricted
 * credential gate and the prefix rules (`readBodySystemTags`, the only
 * producer): a write stores no other body `system_tags`.
 */
export type OperatorSystemTags = SystemTags & {
  readonly [operatorGranted]: true;
};

/**
 * The keys the engine itself stamps into `system_tags`
 * (`conversationSystemTags.ts`, a channel's sessions). The operator's prefix may neither prefix one
 * nor be prefixed by one, so no operator write reaches them.
 */
export const ENGINE_SYSTEM_TAG_KEYS = [
  'conversation',
  'actor',
  'agent',
  'role',
  'channel',
  'address',
] as const;

export type EngineSystemTagKey = (typeof ENGINE_SYSTEM_TAG_KEYS)[number];

/**
 * The bag the engine stamps, from its own keys only; an absent or empty value
 * stamps nothing.
 */
export const engineSystemTags = (
  stamp: Partial<Record<EngineSystemTagKey, string | null | undefined>>
): SystemTags => {
  return Object.fromEntries(
    Object.entries(stamp).filter((entry): entry is [string, string] => {
      return typeof entry[1] === 'string' && entry[1] !== '';
    })
  );
};

const log = createDebug('naturali-engine:system-tags');

const PREFIX_ENV = 'NATURALI_ENGINE_SYSTEM_TAG_PREFIX';

const PREFIX_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

/**
 * The key prefix the operator key may write into `system_tags`
 * (`NATURALI_ENGINE_SYSTEM_TAG_PREFIX`), or null when the deployment names
 * none. Read per call; `loadBootConfig` reads it at boot, so an empty,
 * malformed or engine-key-overlapping value stops the process.
 */
export const systemTagPrefix = (): string | null => {
  const configured = process.env[PREFIX_ENV];
  if (configured === undefined) return null;
  if (!PREFIX_RE.test(configured)) {
    throw new Error(
      `NATURALI_ENGINE_SYSTEM_TAG_PREFIX '${configured}' is not a valid system tag prefix — it must be 1 to 64 letters, digits or the characters _.:-.`
    );
  }
  const overlapping = ENGINE_SYSTEM_TAG_KEYS.filter((key) => {
    return key.startsWith(configured) || configured.startsWith(key);
  });
  if (overlapping.length > 0) {
    throw new Error(
      `NATURALI_ENGINE_SYSTEM_TAG_PREFIX '${configured}' overlaps the engine's own system tag key(s) ${overlapping.join(', ')}.`
    );
  }
  return configured;
};

/**
 * The bag an operator write leaves: its keys must all start with the
 * deployment's prefix (`400 VALIDATION_FAILED` otherwise, and for every key
 * when none is configured). Keys outside the prefix, the engine's own among
 * them, are kept as they are on a replace and a merge alike.
 */
export const resolveOperatorSystemTags = (args: {
  current: SystemTags | null | undefined;
  incoming: SystemTags;
  merge: boolean;
}): SystemTags => {
  const prefix = systemTagPrefix();
  log('resolveOperatorSystemTags: prefix=%s merge=%s', prefix, args.merge);
  if (prefix === null) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'system_tags is not writable: this deployment configures no system tag prefix',
      { keys: Object.keys(args.incoming) }
    );
  }
  const refused = Object.keys(args.incoming).filter((key) => {
    return !key.startsWith(prefix);
  });
  if (refused.length > 0) {
    throw new DomainError(
      'VALIDATION_FAILED',
      `system_tags keys must start with '${prefix}': ${refused.join(', ')}`,
      { keys: refused }
    );
  }
  const kept = Object.fromEntries(
    Object.entries(args.current ?? {}).filter(([key]) => {
      return args.merge || !key.startsWith(prefix);
    })
  );
  return assertTagBagLimits({ ...kept, ...args.incoming });
};

/**
 * The `system_tags` a write leaves on a record whose bag is `current` when its
 * body carries the operator's keys: they replace its prefixed keys, as the
 * `system-tags` `PUT` does. `undefined` when the body carries none.
 */
const bodySystemTags = (args: {
  current: SystemTags | null | undefined;
  incoming: OperatorSystemTags | undefined;
}): SystemTags | undefined => {
  if (args.incoming === undefined) return undefined;
  return resolveOperatorSystemTags({
    current: args.current,
    incoming: args.incoming,
    merge: false,
  });
};

/**
 * The `system_tags` a record starts with: `stamped`, the engine's or an
 * inherited bag, with the body's operator keys replacing its prefixed ones.
 */
export const newRecordSystemTags = (args: {
  stamped?: SystemTags | null;
  incoming: OperatorSystemTags | undefined;
}): SystemTags => {
  return (
    bodySystemTags({ current: args.stamped, incoming: args.incoming }) ??
    args.stamped ??
    {}
  );
};

/**
 * The update a body's operator keys make to a record whose bag is `current`;
 * empty when the body names none.
 */
export const operatorSystemTagsUpdate = (args: {
  current: SystemTags | null | undefined;
  incoming: OperatorSystemTags | undefined;
}): { systemTags?: SystemTags } => {
  const systemTags = bodySystemTags(args);
  return systemTags === undefined ? {} : { systemTags };
};
