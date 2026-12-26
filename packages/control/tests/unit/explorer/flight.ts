import type { JsonObject } from 'src/index';

import type { Move } from './model';

/** Actions that somebody carries out, and that have not ended. */
export type Flying = { flying: JsonObject[] };

/** An executor that takes the action, and ends it late, or never. */
export const byExecutor = <W extends Flying>(args: {
  world: W;
  pending: JsonObject | null;
  /** The world once the action has its effect. */
  land: (world: W, action: JsonObject) => W;
}): Move<W>[] => {
  const { world, pending, land } = args;
  const started: Move<W>[] = pending
    ? [
        {
          label: 'the action starts',
          world: { ...world, flying: [...world.flying, pending] },
          executes: true,
        },
      ]
    : [];
  const ended = world.flying.flatMap((action, index) => {
    const left = { ...world, flying: world.flying.toSpliced(index, 1) };
    return [
      { label: 'the action lands', world: land(left, action) },
      { label: 'the action is lost', world: left },
    ];
  });
  return [...started, ...ended];
};

/** An executor starts only what it ends before the deadline of the action. */
export const grounded = <W extends Flying>(world: W): W => {
  return { ...world, flying: [] };
};

export const areTwoAlive = (
  { flying }: Flying,
  pending: JsonObject | null
): boolean => {
  return flying.length + (pending ? 1 : 0) > 1;
};
