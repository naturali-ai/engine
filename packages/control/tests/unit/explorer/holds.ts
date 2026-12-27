import type { Kind } from 'src/index';

import { accepted } from '../fixtures/kinds';
import { explore } from './explore';
import { walkBoth } from './lockstep';
import type { Exploring, Verdict } from './model';
import { expectPublished } from './published';
import type { Edit } from './samples';

const TIMEOUT = 300_000;

type Explored<W> = { exploring: Exploring<W> } & Verdict;

/** A world, with the kind as it is or with a defect planted. */
export type Worlds<W> = Record<string, (edit?: Edit) => Exploring<W>>;

/**
 * The kind holds in each world, and gives there every reason it has but the
 * spare ones. A defect is planted in one of those worlds, in a kind that may be
 * published, so nothing else may be what finds it.
 */
export const describeKind = <W>(args: {
  kind: Kind;
  worlds: Worlds<W>;
  spare: string[];
  /** What only a person may send. */
  people: string[];
  /** Whether a host repeats a path to each decision. */
  isPublished?: boolean;
  /** The defect, its world, and what is found there. */
  defects: [name: string, world: string, edit: Edit, what: string][];
}): void => {
  const { kind, worlds, spare, people, defects, isPublished } = args;
  const names = Object.keys(worlds);
  const explored = new Map<string, Explored<W>>();

  /** Explored by the first test that asks, whichever that is. */
  const exploredIn = (name: string): Explored<W> => {
    const known = explored.get(name);
    if (known) return known;
    const exploring = worlds[name]();
    const found = { exploring, ...explore(exploring) };
    explored.set(name, found);
    return found;
  };

  test('is a kind', () => {
    accepted(JSON.parse(JSON.stringify(kind)));
  });

  test.each(people)('lets only a person send %s', (event) => {
    const senders = Object.values(kind.roles).filter((role) => {
      return role.class === 'actor' && role.events?.includes(event);
    });
    expect(senders).toEqual([
      expect.objectContaining({ principal_kind: ['human'] }),
    ]);
  });

  test.each(names)(
    'holds with %s',
    (name) => {
      const { exploring, broken } = exploredIn(name);
      expect(broken).toBeNull();
      walkBoth(exploring, 1);
    },
    TIMEOUT
  );

  test(
    'gives every reason in some world',
    () => {
      const reached = names.flatMap((name) => {
        return exploredIn(name).reasons;
      });
      const unreached = Object.keys(kind.reasons).filter((reason) => {
        return !reached.includes(reason);
      });
      expect(unreached.sort()).toEqual(spare);
    },
    TIMEOUT
  );

  if (isPublished) {
    test(
      'publishes a path to each decision',
      () => {
        expectPublished(names.map(exploredIn));
      },
      TIMEOUT
    );
  }

  test.each(defects)(
    'finds a planted defect: %s',
    (_, name, edit, what) => {
      const exploring = worlds[name](edit);
      accepted(JSON.parse(JSON.stringify(exploring.kind)));
      expect(explore(exploring).broken?.what).toBe(what);
    },
    TIMEOUT
  );
};
