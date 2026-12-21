/**
 * What a route checks on its caller, beyond the action itself, to serve an
 * action. A grant holding the action holds these too, or the call is refused
 * when it runs: a route checking a need names its action here
 * (`tests/harness/embeddingSpend.test.mjs`).
 */
import { EMBEDDING_SPEND } from './embeddingSpend';
import type { CarriedAction } from './writerRule';

export const ACTION_RUNTIME_NEEDS = {
  // A query is embedded and billed to the caller's project.
  'knowledge:SearchKnowledge': [EMBEDDING_SPEND],
  'playbooks:SearchPlaybookKnowledge': [EMBEDDING_SPEND],
} as const satisfies Record<string, readonly CarriedAction[]>;

type Needs = typeof ACTION_RUNTIME_NEEDS;

/** An action whose route spends embeddings on its caller's behalf. */
export type EmbeddingSpender = {
  [K in keyof Needs]: Extract<
    Needs[K][number],
    typeof EMBEDDING_SPEND
  > extends never
    ? never
    : K;
}[keyof Needs];

/**
 * The embedding spend `action`'s route checks, as the table declares it. A
 * spender listing another need first fails typecheck here.
 */
export const embeddingSpendOf = (
  action: EmbeddingSpender
): typeof EMBEDDING_SPEND => {
  return ACTION_RUNTIME_NEEDS[action][0];
};
