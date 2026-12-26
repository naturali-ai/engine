import type { Kind } from 'src/index';

import { accepted } from '../fixtures/kinds';
import { explore } from './explore';
import { walkBoth } from './lockstep';
import type { Exploring, Verdict } from './model';
import { expectPublished } from './published';
import type { Edit } from './samples';

/** A world, with the kind as it is or with a defect planted. */
export type Worlds<W> = Record<string, (edit?: Edit) => Exploring<W>>;

const reachedIn = <W>(exploring: Exploring<W>): Verdict => {
  const verdict = explore(exploring);
  const { broken } = verdict;
  expect(broken).toBeNull();
  walkBoth(exploring, 1);
  return verdict;
};

/**
 * The kind holds in each world, and gives there every reason it has but the
 * spare ones. A defect is planted in one of those worlds, so nothing else may
 * be what finds it.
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
  const reached = new Set<string>();
  const explored: Parameters<typeof expectPublished>[0] = [];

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

  test.each(Object.keys(worlds))(
    'holds with %s',
    (name) => {
      const exploring = worlds[name]();
      const { reasons, paths } = reachedIn(exploring);
      for (const reason of reasons) reached.add(reason);
      explored.push({ exploring, paths });
    },
    300_000
  );

  test('gives every reason in some world', () => {
    const unreached = Object.keys(kind.reasons).filter((reason) => {
      return !reached.has(reason);
    });
    expect(unreached.sort()).toEqual(spare);
  });

  if (isPublished) {
    test('publishes a path to each decision', () => {
      expectPublished(explored);
    });
  }

  test.each(defects)(
    'finds a planted defect: %s',
    (_, name, edit, what) => {
      expect(explore(worlds[name](edit)).broken?.what).toBe(what);
    },
    300_000
  );
};
