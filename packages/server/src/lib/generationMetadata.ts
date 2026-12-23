import {
  getGeneration,
  type PersistedGeneration,
  updateGenerationRecord,
} from './generations';

// Shallow-merged so repeated patches accumulate. The bag holds only caller
// keys — server-owned state lives in its own columns — so a merge here cannot
// touch attribution.
export const updateGenerationMetadata = async (args: {
  publicId: string;
  projectIds?: number[];
  metadata: Record<string, unknown>;
}): Promise<PersistedGeneration | null> => {
  const existing = await getGeneration({
    publicId: args.publicId,
    projectIds: args.projectIds,
  });
  if (!existing) return null;

  const merged = { ...(existing.metadata ?? {}), ...args.metadata };

  return updateGenerationRecord({
    publicId: args.publicId,
    metadata: merged,
  });
};
