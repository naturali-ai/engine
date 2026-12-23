import type { Kind } from 'src/index';

import { accepted } from '../fixtures/kinds';
import { explore } from './explore';
import { walkBoth } from './lockstep';
import type { Exploring } from './model';
import type { Edit } from './samples';

/** A world, with the kind as it is or with a defect planted. */
export type Worlds<W> = Record<string, (edit?: Edit) => Exploring<W>>;

const reachedIn = <W>(exploring: Exploring<W>): string[] => {
  const { broken, reasons } = explore(exploring);
  expect(broken).toBeNull();
  walkBoth(exploring, 1);
  return reasons;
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
  /** The defect, its world, and what is found there. */
  defects: [name: string, world: string, edit: Edit, what: string][];
}): void => {
  const { kind, worlds, spare, people, defects } = args;
  const reached = new Set<string>();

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
      for (const reason of reachedIn(worlds[name]())) reached.add(reason);
    },
    300_000
  );

  test('gives every reason in some world', () => {
    const unreached = Object.keys(kind.reasons).filter((reason) => {
      return !reached.has(reason);
    });
    expect(unreached.sort()).toEqual(spare);
  });

  test.each(defects)(
    'finds a planted defect: %s',
    (_, name, edit, what) => {
      expect(explore(worlds[name](edit)).broken?.what).toBe(what);
    },
    300_000
  );
};
