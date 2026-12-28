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
    expand: '2026-12-28-supervision-watch-observer',
    oldShape:
      "supervision_watches rows whose observer_identity is '', of who wrote before it, and the default; supervisions.seen_count",
    shims: [
      'packages/postgresdb/src/models/Supervision.ts',
      'packages/postgresdb/src/rowInvariants.ts',
      'packages/postgresdb/tests/unit/tests/rowInvariants.test.ts',
      'packages/postgresdb/tests/unit/tests/supervisionHistory.ts',
      'packages/server/src/lib/supervisionDue.ts',
      'packages/server/tests/unit/tests/rest/supervisionFormat.test.ts',
      'packages/server/tests/unit/tests/rest/supervisionReads.test.ts',
    ],
  },
];
