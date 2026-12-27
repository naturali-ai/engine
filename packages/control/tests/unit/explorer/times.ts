import { evaluate } from 'src/expr/evaluate';
import { type JsonObject, type JsonValue, type Kind } from 'src/index';

import { isObject, isVar, refuse, type Use, usesOf, writesOf } from './uses';

/** Times of the domain, and the seconds the kind adds to them. */
type Clock = { paths: Set<string>; offsets: JsonValue[] };

const COMPARES = ['<', '<=', '>', '>='];

const CLOCKS = new WeakMap<Kind, Clock>();

const isNow = (node: JsonValue): boolean => {
  return isVar(node, 'now');
};

const pathOf = (node: JsonValue): string => {
  return isObject(node) && typeof node.var === 'string'
    ? node.var
    : refuse('what it compares with now');
};

/** What is compared with `now`: a time, or one with some seconds added. */
const clockOf = (kind: Kind): Clock => {
  const known = CLOCKS.get(kind);
  if (known) return known;
  const paths = new Set<string>();
  const offsets: JsonValue[] = [];
  for (const { path, within, beside } of usesOf(kind)) {
    if (path !== 'now' || !COMPARES.includes(within)) continue;
    const [other = null] = beside.filter((node) => {
      return !isNow(node);
    });
    const added = isObject(other) ? other.time_add : null;
    if (Array.isArray(added)) {
      paths.add(pathOf(added[0]));
      offsets.push(added[1]);
    } else paths.add(pathOf(other));
  }
  const clock = { paths, offsets };
  CLOCKS.set(kind, clock);
  return clock;
};

/** The most seconds after a domain time at which it still tells something. */
export const reachOf = (kind: Kind, config: JsonObject): number => {
  const seconds = clockOf(kind).offsets.map((expression) => {
    return Number(evaluate({ expression, scope: { config } }));
  });
  return Math.max(0, ...seconds);
};

/** The names that a domain time has, in a reading or in the memory. */
export const timeKeysOf = (kind: Kind): Set<string> => {
  const names = [...clockOf(kind).paths].map((path) => {
    return path.split('.').at(-1) ?? '';
  });
  return new Set(names);
};

/** Whether each input that reads the name only holds that time against `now`, or for null. */
export const isDomainTime = (args: {
  kind: Kind;
  name: string;
  key: string;
  item: JsonValue;
}): boolean => {
  const { kind, name, key, item } = args;
  const { paths } = clockOf(kind);
  const isWhole =
    typeof item === 'string' &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(item);
  const readers = kind.inputs.filter(({ observation }) => {
    return observation.name === name;
  });
  const read = readers.flatMap((input) => {
    const path = `inputs.${input.name}.value.${key}`;
    const isUsed = usesOf(kind).some((use) => {
      return use.path === path && use.within !== 'is_null';
    });
    return isUsed ? [path] : [];
  });
  return (
    isWhole &&
    read.length > 0 &&
    // An operator over a list could hold its times against each other.
    readers.every(({ pick }) => {
      return pick === 'latest';
    }) &&
    read.every((path) => {
      return paths.has(path);
    })
  );
};

/** The memory may keep the present, under a name that holds nothing else. */
const isKept = (kind: Kind, key: string): boolean => {
  const { paths } = clockOf(kind);
  return (
    paths.has(`memory.${key}`) &&
    kind.memory.initial[key] === '' &&
    writesOf(kind).every(([name, value]) => {
      return name !== key || isNow(value) || value === '';
    })
  );
};

/** Whether the use tells the present, or a time only from the present. */
const isClockUse = (kind: Kind, { path, within, beside }: Use): boolean => {
  if (path === 'now') {
    return within.startsWith('set ')
      ? isKept(kind, within.slice('set '.length))
      : COMPARES.includes(within);
  }
  if (!clockOf(kind).paths.has(path) || within === 'is_null') return true;
  if (within === 'time_add') return isVar(beside[0], path);
  return ['!=', '=='].includes(within)
    ? beside.includes('')
    : COMPARES.includes(within) && beside.some(isNow);
};

/**
 * The past is cut where no comparison with `now` tells it apart, so a time of
 * the domain is compared with nothing else, and never kept or sent out.
 */
export const requireModelledClock = (kind: Kind): void => {
  const { paths, offsets } = clockOf(kind);
  const isRead = usesOf(kind).every((use) => {
    return isClockUse(kind, use);
  });
  const written = JSON.stringify([kind.machine, kind.inputs]);
  const adds = written.split('"time_add"').length - 1;
  const isPlain = offsets.every((expression) => {
    return !/"var":"(?!config\.)/.test(JSON.stringify(expression));
  });
  if (!isRead || !isPlain || adds !== offsets.length) {
    refuse('what it does with a time');
  }
  const isOwned = [...paths].every((path) => {
    return /^(inputs\.[^.]+\.value|memory)\.[^.]+$/.test(path);
  });
  if (!isOwned) refuse('a time from elsewhere');
};
