import type { UnionShape } from './actorUnionRules';
import type { Transaction } from './dbTransaction';
import { isPlainObject } from './plainObject';
import { enqueue, kickQueue, type Queue } from './queue';

/** What a union leaves to do once it commits; `actorUnionWorker.ts` runs it. */
export const actorUnions = {
  name: 'actor_unions',
  attempts: 'unlimited',
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return 60_000;
  },
} satisfies Queue;

/**
 * `since` is when the item first ran, after the union committed: work in
 * memory from before it may still write under the actor that went.
 */
export type UnionItem = {
  actor: string;
  shape: UnionShape;
  since: Date | null;
};

export const enqueueUnion = async (args: {
  actor: string;
  shape: UnionShape;
  transaction: Transaction;
}): Promise<void> => {
  await enqueue({
    queue: actorUnions,
    dedupeKey: args.actor,
    transaction: args.transaction,
    payload: { actor: args.actor, shape: args.shape },
  });
  args.transaction.afterCommit(() => {
    kickQueue({ queue: actorUnions });
  });
};

export const storedUnion = (item: UnionItem): Record<string, unknown> => {
  return {
    actor: item.actor,
    shape: item.shape,
    ...(item.since ? { since: item.since.toISOString() } : {}),
  };
};

export const readUnion = (payload: unknown): UnionItem => {
  if (
    !isPlainObject(payload) ||
    typeof payload.actor !== 'string' ||
    (payload.shape !== 'chat' && payload.shape !== 'accounts')
  ) {
    throw new Error('An item of a union stores one it cannot read.');
  }
  return {
    actor: payload.actor,
    shape: payload.shape,
    since: typeof payload.since === 'string' ? new Date(payload.since) : null,
  };
};
