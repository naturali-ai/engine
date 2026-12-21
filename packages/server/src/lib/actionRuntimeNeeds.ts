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

const needsOf = (action: string): readonly CarriedAction[] => {
  return Object.hasOwn(ACTION_RUNTIME_NEEDS, action)
    ? ACTION_RUNTIME_NEEDS[action as keyof Needs]
    : [];
};

/** The embedding spend `action`'s route checks, as the table declares it. */
export const embeddingSpendOf = (
  action: EmbeddingSpender
): typeof EMBEDDING_SPEND => {
  const spend = needsOf(action).find((need) => {
    return need.action === EMBEDDING_SPEND.action;
  });
  if (!spend) throw new Error(`${action} declares no embedding spend.`);
  return EMBEDDING_SPEND;
};

/** Each of `actions`, followed by what its route also checks. */
export const withRuntimeNeeds = (actions: CarriedAction[]): CarriedAction[] => {
  return actions.flatMap((carried) => {
    return [carried, ...needsOf(carried.action)];
  });
};
