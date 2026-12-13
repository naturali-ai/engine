import { createDecisionSourceGrantRewrite } from './decisionSourceGrantRewrite';

/** `orchestrations:SubmitHumanInput` grants answering a run's decisions. */
export const rewriteHumanInputGrants = createDecisionSourceGrantRewrite({
  action: 'orchestrations:SubmitHumanInput',
  sourceType: 'orchestration_run',
  everySource: 'orchestration/*/orchestration_run/*',
});
