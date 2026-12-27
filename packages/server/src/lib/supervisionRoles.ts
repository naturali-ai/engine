import {
  type JsonObject,
  type Kind,
  overlappingRoles,
} from '@naturali/control';

import { DomainError } from '../errors';
import { identitiesOf } from './identifiedPrincipal';

type Named = { type: string; id: string };

/**
 * The roles that must be of different ones, compared by who can act as each, so
 * two credentials of one person do not pass for two. It names the roles, not the
 * identity, which may be the owner of another's key.
 */
export const assertSeparateRoles = async (args: {
  kind: Kind;
  /** One `validateConfig` accepted: each role is a list of `{ type, id }`. */
  config: JsonObject;
}): Promise<void> => {
  const { kind, config } = args;
  const bound = Object.entries(config.roles as Record<string, Named[]>);
  const identities = await identitiesOf(
    bound.flatMap(([, principals]) => {
      return principals;
    })
  );
  const names = bound.flatMap(([role, principals]) => {
    return principals.map(() => {
      return role;
    });
  });
  const holders = names.map((role, index) => {
    return { role, identities: identities[index] };
  });
  const roles = overlappingRoles({ kind, holders });
  if (roles.length === 0) return;
  throw new DomainError(
    'SUPERVISION_ROLE_OVERLAP',
    'The config gives one identity two roles that must be of different ones.',
    { roles }
  );
};
