import { isPlainObject } from './plainObject';
import {
  RESOURCE_GRANT_PRINCIPAL_TYPES,
  type ResourceGrantPrincipalType,
} from './resourceGrantCarriers';

/**
 * Every type a credential or stored work acts as, `ActingPrincipalType` in
 * `principals.yaml`; `principalFieldContract.test.ts` holds the two equal.
 */
export const ACTING_PRINCIPAL_TYPES: readonly (
  'user' | 'api_key' | 'actor' | ResourceGrantPrincipalType
)[] = ['user', 'api_key', 'actor', ...RESOURCE_GRANT_PRINCIPAL_TYPES];

/** The principal that acts: what records credit and refusals name. */
export type ActingPrincipal = {
  type: (typeof ACTING_PRINCIPAL_TYPES)[number];
  id: string;
};

const isActingPrincipalType = (
  value: unknown
): value is ActingPrincipal['type'] => {
  return ACTING_PRINCIPAL_TYPES.some((type) => {
    return type === value;
  });
};

export const parsePrincipal = (value: unknown): ActingPrincipal | null => {
  if (!isPlainObject(value) || typeof value.id !== 'string' || !value.id)
    return null;
  if (!isActingPrincipalType(value.type)) return null;
  return { type: value.type, id: value.id };
};
