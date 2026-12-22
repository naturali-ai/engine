import {
  canonicalJson,
  CanonicalJsonError,
  isJsonObject,
  type JsonObject,
  type JsonValue,
  MAX_CANONICAL_LENGTH,
} from '../json';
import { addSeconds, isCanonicalTime } from '../time';
import { ExpressionError, mismatch } from './error';

type Operator = {
  /** Fewest and most arguments; no `max` means any number. */
  min: number;
  max?: number;
  apply: (args: JsonValue[]) => JsonValue;
};

/** Every observed list fits. A longer one would outrun the static cost. */
export const MAX_LIST_ITEMS = 256;

export const asList = (value: JsonValue): JsonValue[] => {
  if (!Array.isArray(value)) throw mismatch('a list');
  if (value.length > MAX_LIST_ITEMS) {
    throw new ExpressionError({
      reason: 'list_too_long',
      message: `an operator reads a list of at most ${MAX_LIST_ITEMS} items`,
    });
  }
  return value;
};

const asObject = (value: JsonValue): JsonObject => {
  if (!isJsonObject(value)) throw mismatch('an object');
  return value;
};

const asText = (value: JsonValue): string => {
  if (typeof value !== 'string') throw mismatch('text');
  return value;
};

const asNumber = (value: JsonValue): number => {
  if (typeof value !== 'number') throw mismatch('a number');
  return value;
};

export const asBoolean = (value: JsonValue): boolean => {
  if (typeof value !== 'boolean') throw mismatch('a boolean');
  return value;
};

const outOfRange = (): ExpressionError => {
  return new ExpressionError({
    reason: 'not_finite',
    message: 'the result cannot be written',
  });
};

const finite = (value: number): number => {
  if (!Number.isFinite(value)) throw outOfRange();
  return value;
};

const refuseNull = (values: JsonValue[]): void => {
  if (values.includes(null)) {
    throw new ExpressionError({
      reason: 'null_compared',
      message: 'null cannot be compared; test it with is_null',
    });
  }
};

const isEqual = (args: { left: JsonValue; right: JsonValue }): boolean => {
  const { left, right } = args;
  refuseNull([left, right]);
  if (typeof left === 'object' || typeof left !== typeof right) {
    throw mismatch('two scalars of one type');
  }
  return left === right;
};

/** Operators that write each item to compare it: more work than one node. */
export const COMPARES_ITEMS = [
  'distinct_by',
  'set_difference',
  'set_intersection',
  'set_union',
];

/** Negative, zero or positive, as `Array.prototype.sort` reads it. */
const compare = ([left, right]: JsonValue[]): number => {
  refuseNull([left, right]);
  if (typeof left === 'number' && typeof right === 'number') {
    return Math.sign(left - right);
  }
  if (isCanonicalTime(left) && isCanonicalTime(right)) {
    if (left === right) return 0;
    return left < right ? -1 : 1;
  }
  throw mismatch('two numbers or two canonical times');
};

const memberOf = (args: { item: JsonValue; key: string }): JsonValue => {
  const object = asObject(args.item);
  if (!Object.hasOwn(object, args.key)) {
    throw new ExpressionError({
      reason: 'missing_key',
      message: 'an item lacks a key it is compared by',
    });
  }
  return object[args.key];
};

const canonicalIdentity = (value: JsonValue): string => {
  try {
    return canonicalJson(value);
  } catch (error) {
    if (!(error instanceof CanonicalJsonError)) throw error;
    throw new ExpressionError({
      reason: 'not_canonical',
      message: error.message,
    });
  }
};

/**
 * What makes two items the same: the whole value, or the named keys. One
 * operator is refused once its items pass `MAX_CANONICAL_LENGTH` in total.
 */
const identityOf = (keys?: JsonValue) => {
  const names = keys === undefined ? undefined : asList(keys).map(asText);
  let written = 0;
  return (item: JsonValue) => {
    const compared =
      names?.map((key) => {
        return memberOf({ item, key });
      }) ?? item;
    const identity = canonicalIdentity(compared);
    written += identity.length;
    if (written > MAX_CANONICAL_LENGTH) {
      throw new ExpressionError({
        reason: 'not_canonical',
        message: `the compared items have over ${MAX_CANONICAL_LENGTH} characters`,
      });
    }
    return identity;
  };
};

const uniqueBy = (args: {
  list: JsonValue[];
  identity: (item: JsonValue) => string;
  keeps?: (id: string) => boolean;
}): JsonValue[] => {
  const { list, identity, keeps } = args;
  const seen = new Set<string>();
  return list.filter((item) => {
    const id = identity(item);
    if (seen.has(id)) return false;
    seen.add(id);
    return keeps?.(id) ?? true;
  });
};

const selectAgainst = (args: {
  values: JsonValue[];
  keepShared: boolean;
}): JsonValue[] => {
  const [left, right, keys] = args.values;
  const identity = identityOf(keys);
  const others = new Set(asList(right).map(identity));
  return uniqueBy({
    list: asList(left),
    identity,
    keeps: (id) => {
      return others.has(id) === args.keepShared;
    },
  });
};

/**
 * Operators whose arguments are all evaluated first. Closed: adding one is
 * compatible, because an unknown operator is refused at publication.
 */
export const OPERATORS: Record<string, Operator> = {
  '==': {
    min: 2,
    max: 2,
    apply: ([left, right]) => {
      return isEqual({ left, right });
    },
  },
  '!=': {
    min: 2,
    max: 2,
    apply: ([left, right]) => {
      return !isEqual({ left, right });
    },
  },
  '<': {
    min: 2,
    max: 2,
    apply: (args) => {
      return compare(args) < 0;
    },
  },
  '<=': {
    min: 2,
    max: 2,
    apply: (args) => {
      return compare(args) <= 0;
    },
  },
  '>': {
    min: 2,
    max: 2,
    apply: (args) => {
      return compare(args) > 0;
    },
  },
  '>=': {
    min: 2,
    max: 2,
    apply: (args) => {
      return compare(args) >= 0;
    },
  },
  '!': {
    min: 1,
    max: 1,
    apply: ([value]) => {
      return !asBoolean(value);
    },
  },
  '+': {
    min: 2,
    apply: (args) => {
      return finite(
        args.map(asNumber).reduce((sum, value) => {
          return sum + value;
        })
      );
    },
  },
  '-': {
    min: 2,
    max: 2,
    apply: ([left, right]) => {
      return finite(asNumber(left) - asNumber(right));
    },
  },
  is_null: {
    min: 1,
    max: 1,
    apply: ([value]) => {
      return value === null;
    },
  },
  in: {
    min: 2,
    max: 2,
    apply: ([left, list]) => {
      refuseNull([left]);
      return (
        asList(list).filter((right) => {
          return isEqual({ left, right });
        }).length > 0
      );
    },
  },
  len: {
    min: 1,
    max: 1,
    apply: ([list]) => {
      return asList(list).length;
    },
  },
  append: {
    min: 2,
    max: 2,
    apply: ([list, item]) => {
      return [...asList(list), item];
    },
  },
  keys: {
    min: 1,
    max: 1,
    apply: ([object]) => {
      return asList(Object.keys(asObject(object)).sort());
    },
  },
  time_add: {
    min: 2,
    max: 2,
    apply: ([time, seconds]) => {
      if (!isCanonicalTime(time) || !Number.isSafeInteger(seconds)) {
        throw mismatch('a canonical time and whole seconds');
      }
      const result = addSeconds({ time, seconds: asNumber(seconds) });
      if (result === undefined) throw outOfRange();
      return result;
    },
  },
  set_difference: {
    min: 2,
    max: 3,
    apply: (values) => {
      return selectAgainst({ values, keepShared: false });
    },
  },
  set_intersection: {
    min: 2,
    max: 3,
    apply: (values) => {
      return selectAgainst({ values, keepShared: true });
    },
  },
  set_union: {
    min: 2,
    max: 3,
    apply: ([left, right, keys]) => {
      return uniqueBy({
        list: [...asList(left), ...asList(right)],
        identity: identityOf(keys),
      });
    },
  },
  distinct_by: {
    min: 2,
    max: 2,
    apply: ([list, key]) => {
      return uniqueBy({ list: asList(list), identity: identityOf([key]) });
    },
  },
  first_of: {
    min: 2,
    max: 2,
    apply: ([values, order]) => {
      const present = new Set(asList(values).map(asText));
      return (
        asList(order)
          .map(asText)
          .find((value) => {
            return present.has(value);
          }) ?? null
      );
    },
  },
};
