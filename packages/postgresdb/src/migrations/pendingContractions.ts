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
    expand: '2026-12-17-system-tags',
    oldShape:
      'system.* keys in tags of a row the previous release inserts (the system_tags_from_previous_release trigger), iam:ResourceTag/system.<x> conditions it stores, and a nullable system_tags',
    shims: ['packages/postgresdb/src/utils/systemTags.ts'],
  },
  {
    expand: '2026-12-17-formation-metadata-jsonb',
    oldShape:
      'formations.metadata (json) and the formations_metadata_keep_equal trigger and function',
    shims: [],
  },
];
