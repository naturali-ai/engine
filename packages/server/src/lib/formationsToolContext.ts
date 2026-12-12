import { isFormationExpression } from './formation-modules/formationSpecLoader';
import type { ValidationError } from './formationsTypes';
import { isPlainObject } from './plainObject';
import {
  assertNoReservedPrefixKeys,
  isReservedPrefixKey,
  reservedPrefixKeysMessage,
} from './toolContext';

/** Every property that assigns `tool_context` keys, in any casing. */
const CARRIER_KEYS = new Set(['toolcontext', 'itemtoolcontext']);

const isCarrierKey = (key: string): boolean => {
  return CARRIER_KEYS.has(key.replace(/_/g, '').toLowerCase());
};

type ReservedAssignment = { field: string; reserved: string[] };

/**
 * Each bag in `value` assigning a key under the reserved prefix, at any depth:
 * a resource's own `tool_context`, and a graph node's `item_tool_context`. By
 * name rather than per resource type, so a carrier a new type declares is
 * held to it too.
 */
const reservedAssignmentsIn = (args: {
  value: unknown;
  path: string;
}): ReservedAssignment[] => {
  if (Array.isArray(args.value)) {
    return args.value.flatMap((item, index) => {
      return reservedAssignmentsIn({
        value: item,
        path: `${args.path}[${index}]`,
      });
    });
  }
  if (!isPlainObject(args.value) || isFormationExpression(args.value)) {
    return [];
  }
  return Object.entries(args.value).flatMap(([key, value]) => {
    const field = `${args.path}.${key}`;
    const reserved =
      isCarrierKey(key) && isPlainObject(value) && !isFormationExpression(value)
        ? Object.keys(value).filter(isReservedPrefixKey)
        : [];
    return [
      ...(reserved.length > 0 ? [{ field, reserved }] : []),
      ...reservedAssignmentsIn({ value, path: field }),
    ];
  });
};

/** The template's resources whose formation module hooks run: typed ones. */
const reservedAssignmentsInTemplate = (
  template: unknown
): ReservedAssignment[] => {
  const resources =
    isPlainObject(template) && isPlainObject(template.resources)
      ? template.resources
      : {};
  return Object.entries(resources).flatMap(([logicalId, decl]) => {
    if (!isPlainObject(decl) || typeof decl.type !== 'string') return [];
    return reservedAssignmentsIn({
      value: decl.properties,
      path: `resources.${logicalId}.properties`,
    });
  });
};

/**
 * Throws `INVALID_TOOL_CONTEXT_KEY` (400) when a resource assigns a reserved
 * `tool_context` key, so a template answers with the code every other carrier
 * refuses it with.
 */
export const assertNoReservedToolContextKeysInTemplate = (
  template: unknown
): void => {
  const [first] = reservedAssignmentsInTemplate(template);
  if (first) {
    assertNoReservedPrefixKeys({ field: first.field, keys: first.reserved });
  }
};

/** The same refusals as validation errors, for a read that reports them. */
export const reservedToolContextKeyErrors = (
  template: unknown
): ValidationError[] => {
  return reservedAssignmentsInTemplate(template).map((assignment) => {
    return {
      path: assignment.field,
      message: reservedPrefixKeysMessage(assignment),
    };
  });
};
