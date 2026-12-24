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
    expand: '2026-12-24-sealed-credential-columns',
    oldShape:
      'The clear credential columns (CLEAR_CREDENTIAL_COLUMNS), their sealed_credential_clears triggers and the function',
    shims: [
      'packages/server/src/lib/clearColumnSealing.ts',
      'packages/server/src/server.ts',
      'packages/server/tests/unit/tests/jobs/clearColumnSealing.test.ts',
    ],
  },
];
