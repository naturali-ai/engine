/**
 * The generations no request waits for, as items of the internal queue
 * (`lib/queue`): what one runs with, sealed until it starts.
 * `generationWorker.ts` runs them.
 */
import createDebug from 'debug';

import { currentToolContext, readWorkAuthority } from './actorAuthority';
import type { Transaction } from './dbTransaction';
import { currentCausationChain } from './eventCausation';
import { isPlainObject } from './plainObject';
import { enqueue, type Queue } from './queue';
import { openValue, sealValue } from './queuedSecrets';
import type { ReplayedWindow } from './replayRefusal';
import { storedAuthority, type WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:generation');

export const backgroundGenerations = {
  name: 'background_generations',
  attempts: 5,
  onInterrupted: 'repeat',
  leaseTtlMs: () => {
    return 60_000;
  },
} satisfies Queue;

/**
 * What a turn accepted and not started runs with, beside its record. The
 * messages are the ones its model is sent, resolved: rebuilding them would run
 * a `tool_output` message's tool and meter its retrieval again.
 */
export type QueuedTurn = {
  agentId: string;
  agentVersion: number;
  projectIds?: number[];
  runProjectId?: number;
  traceId: string;
  parentTraceId: string | null;
  rootTraceId: string | null;
  sessionId?: string;
  messages: Array<{ role: string; content: unknown }>;
  toolContext: Record<string, string> | null;
  guardrailContext: Record<string, unknown> | null;
  remainingDepth: number | null;
  connectionNotice: boolean;
  citesSources: boolean;
  replayed: ReplayedWindow | null;
  model?: string;
};

const isQueuedTurn = (value: unknown): value is QueuedTurn => {
  return (
    isPlainObject(value) &&
    typeof value.agentId === 'string' &&
    Array.isArray(value.messages)
  );
};

/** Enqueues the turn in the transaction that records its generation. */
export const enqueueGeneration = async (args: {
  generationId: string;
  projectId: number;
  turn: QueuedTurn;
  authority: WorkAuthority | null;
  transaction: Transaction;
}): Promise<void> => {
  log('enqueueGeneration: generationId=%s', args.generationId);
  await enqueue({
    queue: backgroundGenerations,
    group: args.generationId,
    transaction: args.transaction,
    payload: {
      generation_id: args.generationId,
      causation_chain: currentCausationChain(),
      // Content and credentials: at rest only encrypted, until the turn starts.
      turn: sealValue(args.turn),
      authority: sealValue(await storedAuthority(args)),
    },
  });
};

export const openQueuedTurn = async (
  payload: Record<string, unknown>
): Promise<{ turn: QueuedTurn; authority: WorkAuthority | null }> => {
  const turn = openValue(payload.turn);
  if (!isQueuedTurn(turn)) {
    throw new Error('A queued generation stores a turn it cannot read.');
  }
  return {
    turn: {
      ...turn,
      toolContext:
        turn.toolContext && (await currentToolContext(turn.toolContext)),
    },
    authority: await readWorkAuthority(openValue(payload.authority)),
  };
};

/** What an item keeps once its turn starts or it fails: which one it was. */
export const startedPayload = (
  payload: Record<string, unknown>
): Record<string, unknown> => {
  return { generation_id: payload.generation_id };
};
