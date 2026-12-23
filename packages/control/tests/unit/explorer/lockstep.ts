import { canonicalOf } from './canonical';
import { nextOf, opening } from './explore';
import type { Exploring } from './model';

/** One same path, over states as they are and over the reduced ones. */
export const walkBoth = <W>(exploring: Exploring<W>, seed: number): void => {
  const canonical = canonicalOf(exploring);
  const answersOf = (moves: ReturnType<typeof nextOf<W>>) => {
    return moves.map(({ label, what, isChange }) => {
      return { label, what, isChange };
    });
  };
  let whole = opening(exploring);
  let reduced = canonical(whole);
  let random = seed;
  for (let count = 0; count < 300; count += 1) {
    const ways = nextOf(exploring, whole);
    const same = nextOf(exploring, reduced);
    expect(answersOf(same)).toEqual(answersOf(ways));
    random = (random * 48_271) % 2_147_483_647;
    const taken = random % ways.length;
    whole = ways[taken].state;
    reduced = canonical(same[taken].state);
  }
};
