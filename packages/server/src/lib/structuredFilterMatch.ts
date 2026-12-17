import { isPlainObject } from './plainObject';
import {
  type Condition,
  EXISTS_OPERATOR,
  type FieldFilter,
  hasStructuredFilter,
  jsonTypeOf,
  type Orderable,
  PREFIX_OPERATOR,
  type RangeOperator,
  type StructuredFilter,
} from './structuredFilter';

const boundHolds = (args: {
  operator: RangeOperator;
  actual: Orderable;
  value: Orderable;
}): boolean => {
  const { operator, actual, value } = args;
  if (operator === 'gt') return actual > value;
  if (operator === 'gte') return actual >= value;
  if (operator === 'lt') return actual < value;
  return actual <= value;
};

const isOrderable = (value: unknown): value is Orderable => {
  return typeof value === 'string' || typeof value === 'number';
};

const conditionHolds = (args: {
  condition: Condition;
  present: boolean;
  actual: unknown;
}) => {
  const { condition, present, actual } = args;
  if (condition.operator === EXISTS_OPERATOR) {
    return condition.value === present;
  }
  if (!present) return false;
  if (condition.operator === PREFIX_OPERATOR) {
    return typeof actual === 'string' && actual.startsWith(condition.value);
  }
  return (
    isOrderable(actual) &&
    typeof actual === jsonTypeOf(condition.value) &&
    boundHolds({ operator: condition.operator, actual, value: condition.value })
  );
};

const fieldMatches = (args: {
  filter: FieldFilter;
  present: boolean;
  actual: unknown;
}) => {
  const { filter, present, actual } = args;
  if (filter.kind === 'eq') return present && actual === filter.value;
  if (filter.kind === 'in') {
    return (
      present &&
      filter.values.some((value) => {
        return value === actual;
      })
    );
  }
  return filter.conditions.every((condition) => {
    return conditionHolds({ condition, present, actual });
  });
};

/**
 * The filter asked of one in-memory object, with the meaning the compiled
 * query gives it: equality and `in` compare a top-level value exactly, an
 * ordering holds only on a value of its operand's type, and a prefix only on a
 * string. An absent field matches only `exists: false`.
 */
export const matchesStructuredFilter = (args: {
  filter: StructuredFilter | undefined;
  data: unknown;
}): boolean => {
  if (!hasStructuredFilter(args.filter)) return true;
  const data = isPlainObject(args.data) ? args.data : {};
  return Object.entries(args.filter).every(([field, filter]) => {
    return fieldMatches({
      filter,
      present: Object.hasOwn(data, field),
      actual: data[field],
    });
  });
};
