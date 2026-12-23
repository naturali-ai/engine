import type { Citation } from './citationVerification';
import type { Transaction } from './dbTransaction';

/** A completed turn, as its reply is written to its conversation. */
export type StoringTurn = {
  generationId: string;
  content: string;
  citations: Citation[];
  /** The one that writes the reply: what a handler writes commits with it. */
  transaction: Transaction;
};

type TurnStoringHandler = (turn: StoringTurn) => Promise<void>;

const handlers: TurnStoringHandler[] = [];

/**
 * Adds what must commit with the reply of a conversation turn, whichever route
 * completed it. A handler that throws leaves the reply unwritten, so it only
 * writes rows: no provider call.
 */
export const onTurnStoring = (handler: TurnStoringHandler): void => {
  handlers.push(handler);
};

export const turnStoring = async (turn: StoringTurn): Promise<void> => {
  for (const handler of handlers) await handler(turn);
};
