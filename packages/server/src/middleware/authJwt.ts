import {
  BEARER_TOKEN_TYPES,
  type BearerTokenType,
  type VerifiedToken,
  verifyToken,
} from '../lib/signedTokens';
import { type BoundClaims, holdsItsBound } from './authBound';

/**
 * The claims a bearer JWT carries, by its `typ`. Every kind but a login token
 * is pinned to a project (`prj`).
 */
export type JwtClaims = {
  publicId: string;
  role: string;
  prj?: string;
  scope?: string;
  key?: string;
} & BoundClaims &
  (
    | { typ: 'login' }
    | { typ: 'oauth'; prj: string }
    | { typ: 'iam'; prj: string; key: string }
  );

const isJwtClaims = (
  claims: VerifiedToken<BearerTokenType>
): claims is VerifiedToken<BearerTokenType> & JwtClaims => {
  if (typeof claims.publicId !== 'string') return false;
  if (claims.typ === 'login') return claims.prj === undefined;
  if (typeof claims.prj !== 'string') return false;
  if (claims.typ === 'iam') return typeof claims.key === 'string';
  return true;
};

/** Verifies a bearer JWT, or null when it is not a valid bearer token of ours. */
export const verifyJwtClaims = (token: string): JwtClaims | null => {
  const claims = verifyToken({ token, accept: BEARER_TOKEN_TYPES });
  if (!claims || !isJwtClaims(claims)) return null;
  return holdsItsBound(claims) ? claims : null;
};
