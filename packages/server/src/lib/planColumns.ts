import type { PlanState } from './planShape';

/** Where a plan's row keeps what each state names. */
export const PLAN_STATE_COLUMNS = {
  active: { quotas: 'activeQuotas', policyIds: 'activePolicyIds' },
  past_due: { quotas: 'pastDueQuotas', policyIds: 'pastDuePolicyIds' },
  ended: { quotas: 'endedQuotas', policyIds: 'endedPolicyIds' },
} as const satisfies Record<PlanState, Record<string, string>>;
