/**
 * The turns this process accepted and left to the queue, ready to run: its own
 * worker starts one from here, with nothing to rebuild.
 */
import type { PreparedTurn } from './generationDispatch';

/** Past it, another process took the turn's item. */
const HELD_MS = 60_000;

export type HeldTurn = {
  turn: PreparedTurn;
  abortSignal?: AbortSignal;
  /** The turn ended, or runs in another process. */
  onLeft?: () => void;
};

const held = new Map<string, HeldTurn & { timer: NodeJS.Timeout }>();

/** The turn, once: whoever takes it runs it. */
export const takeHeldTurn = (generationId: string): HeldTurn | undefined => {
  const taken = held.get(generationId);
  clearTimeout(taken?.timer);
  held.delete(generationId);
  return taken;
};

export const holdTurn = (args: HeldTurn): void => {
  const { generationId } = args.turn.ctx;
  const timer = setTimeout(() => {
    takeHeldTurn(generationId)?.onLeft?.();
  }, HELD_MS);
  timer.unref();
  held.set(generationId, { ...args, timer });
};
