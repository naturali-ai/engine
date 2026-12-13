/**
 * Every expand whose contract has not merged (`.claude/rules/postgresdb.md`).
 * `tests/harness/pendingContractions.test.mjs` fails when an entry outlives the
 * release after its expand, or disagrees with the code's markers.
 */
export type PendingContraction = {
  /** The expand migration's `name`. */
  expand: string;
  /** The column, table or value form the contract removes. */
  oldShape: string;
  /** Every file outside `src/migrations/` carrying this expand's marker. */
  shims: string[];
};

export const PENDING_CONTRACTIONS: PendingContraction[] = [
  {
    expand: '2026-12-12-approvals-are-decisions',
    oldShape:
      'approval_items and the ApprovalItem model; approvals: actions in stored statements; the approval_created and approval_resolved activity kinds',
    shims: [
      'packages/postgresdb/src/models/ActivityEntry.ts',
      'packages/server/src/lib/projectDependents.ts',
    ],
  },
  {
    expand: '2026-12-12-playbook-decision-nodes',
    oldShape:
      '`confirm` nodes in playbooks.definition and playbook_versions.config; playbooks:ConfirmPlaybookCaseNode in stored statements',
    shims: [
      'packages/postgresdb/src/models/Playbook.ts',
      'packages/postgresdb/src/models/PlaybookVersion.ts',
      'packages/postgresdb/src/utils/playbookDecisionNodes.ts',
      'packages/postgresdb/tests/unit/tests/migrationPlaybookDecisionNodes.test.ts',
      'packages/server/src/lib/playbookCaseDecisionBackfill.ts',
      'packages/server/src/server.ts',
    ],
  },
  {
    expand: '2026-12-12-decision-nodes',
    oldShape:
      '`human` and `approval` nodes in stored orchestrations and versions; `human_input` and `approval` required actions on parked runs; orchestrations:SubmitHumanInput in stored statements',
    shims: [],
  },
  {
    expand: '2026-12-13-orchestration-node-prompt-agent-only',
    oldShape:
      '`prompt` on non-agent nodes in stored orchestrations and versions',
    shims: [],
  },
];
