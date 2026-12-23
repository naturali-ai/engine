/** Columns a new generation's record states of its turn, none of them content. */
import {
  NO_PROVENANCE,
  provenanceColumns,
  type ProvenanceCounts,
} from './generationProvenance';
import type { GenerationClock } from './instructionTemplates';
import type { KnowledgeRetrieval } from './knowledgeRetrievalRecord';

export const metricColumns = (args: {
  toolSurface?: Record<string, unknown> | null;
  retrieval?: KnowledgeRetrieval;
  provenance?: ProvenanceCounts;
}) => {
  return {
    // Not a content column: three integers describing the request, which a
    // purge and zero-retention both leave standing.
    toolSurface: args.toolSurface ?? null,
    // Pointers, not text — see the column.
    retrieval: args.retrieval ?? null,
    // Counts, not content — see the columns.
    ...provenanceColumns(args.provenance ?? NO_PROVENANCE),
  };
};

export const clockColumns = (clock: GenerationClock | null) => {
  return {
    startedAt: clock?.now ?? new Date(),
    timezone: clock?.timezone ?? null,
  };
};
