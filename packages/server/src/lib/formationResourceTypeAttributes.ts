/**
 * The attributes a registered type's handler `read` publishes, declared so
 * template validation can refuse a `ref_attr` naming any other one before a
 * deploy writes anything.
 */

import type { HandlerCapability } from './formationResourceTypeConfig';

/** Absent: the registration declares none, and any attribute is accepted. */
export const parsePublishedAttributes = (args: {
  value: unknown;
  capabilities: ReadonlySet<HandlerCapability>;
  fail: (message: string) => never;
}): ReadonlySet<string> | undefined => {
  const { value, capabilities, fail } = args;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    return fail('`attributes` must be an array of non-empty strings');
  }
  const parsed = new Set<string>();
  for (const name of value) {
    if (typeof name !== 'string' || name.length === 0) {
      return fail('`attributes` must be an array of non-empty strings');
    }
    if (parsed.has(name)) {
      return fail(`\`attributes\` names '${name}' more than once`);
    }
    parsed.add(name);
  }
  // Attributes come from the handler's `read` answer; without it none resolve.
  if (!capabilities.has('read')) {
    return fail('`attributes` needs the `read` capability');
  }
  return parsed;
};
