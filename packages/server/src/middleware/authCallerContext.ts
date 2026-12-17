import { type CallerContext, requestCallerContext } from '../lib/callerContext';
import { issuingKeyProject } from '../lib/onBehalfOf';
import type { ResolvedCredential } from './authOnBehalfOf';

/**
 * The caller context a request's header asserts, read against the project of
 * the key it is made with; none for an unauthenticated request.
 */
export const callerContextOf = (args: {
  headers: Record<string, string | string[] | undefined>;
  resolved: ResolvedCredential | undefined;
}): CallerContext => {
  if (!args.resolved) return {};
  return requestCallerContext({
    headers: args.headers,
    keyProjectPublicId: issuingKeyProject(args.resolved.authUser),
  });
};
