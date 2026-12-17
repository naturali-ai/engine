/**
 * Every write of a system-tagged row states `system_tags`: the expand's
 * trigger reads `NULL` as a row the previous release inserted.
 * expand-contract: 2026-12-17-system-tags
 */
export const stateSystemTags = (instance: {
  systemTags: Record<string, string> | null;
}): void => {
  if (instance.systemTags === null || instance.systemTags === undefined) {
    instance.systemTags = {};
  }
};
