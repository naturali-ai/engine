import { createDecisionSourceGrantRewrite } from './decisionSourceGrantRewrite';

export const CONFIRM = 'playbooks:ConfirmPlaybookCaseNode';

/** `playbooks:ConfirmPlaybookCaseNode` grants answering a case's decisions. */
export const rewritePlaybookConfirmGrants = createDecisionSourceGrantRewrite({
  action: CONFIRM,
  sourceType: 'playbook_case',
  everySource: 'playbook/*/playbook_case/*',
});
