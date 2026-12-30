import type { PlanState } from './planShape';

/** Where a plan's row keeps what each state names. */
export const PLAN_STATE_COLUMNS = {
  active: {
    quotas: 'activeQuotas',
    policyIds: 'activePolicyIds',
    features: 'activeFeatures',
  },
  past_due: {
    quotas: 'pastDueQuotas',
    policyIds: 'pastDuePolicyIds',
    features: 'pastDueFeatures',
  },
  ended: {
    quotas: 'endedQuotas',
    policyIds: 'endedPolicyIds',
    features: 'endedFeatures',
  },
} as const satisfies Record<PlanState, Record<string, string>>;
