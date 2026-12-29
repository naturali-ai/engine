import type { db } from '../db';
import type { CallSubject } from './callSubject';

type QuotaInstance = InstanceType<(typeof db)['Quota']>;

// Which scope to report when several quotas breach at once — the most specific
// wins. `actor` outranks `agent` because it names one end user, the most
// actionable thing to tell a caller who was just blocked.
export const scopeRank = (scope: string): number => {
  if (scope === 'actor') return 6;
  if (scope === 'actor_group') return 5;
  if (scope === 'agent') return 4;
  if (scope === 'api_key' || scope === 'ai_provider') return 3;
  if (scope === 'organization') return 1;
  return 2;
};

/** Who a call is, by the quota scope that names them; null for no one. */
export const namedByScope = (args: {
  scope: string;
  subject: CallSubject;
}): string | null => {
  const { agent, actor, actorGroupPublicId } = args.subject;
  if (args.scope === 'agent') return agent?.publicId ?? null;
  if (args.scope === 'actor') return actor?.publicId ?? null;
  if (args.scope === 'actor_group') return actorGroupPublicId;
  return null; // api_key token/cost is never aggregatable
};

/**
 * Whether a `units` quota, or a `tokens` / `cost_usd` one over every provider,
 * holds the call.
 */
export const spendQuotaMatches = (args: {
  quota: QuotaInstance;
  subject: CallSubject;
}): boolean => {
  const { scope, scopeRef } = args.quota;
  if (scope === 'organization') return true;
  if (scope === 'project') return scopeRef == null;
  const named = namedByScope({ scope, subject: args.subject });
  return named !== null && (scopeRef == null || scopeRef === named);
};
