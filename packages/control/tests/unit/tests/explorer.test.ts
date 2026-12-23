import type { JsonObject, Kind } from 'src/index';

import { canonicalOf } from '../explorer/canonical';
import { explore, nextOf, opening } from '../explorer/explore';
import type { Exploring } from '../explorer/model';
import { edited, fourEyes, restock, shelf } from '../explorer/samples';
import { anyCount } from '../explorer/stock';
import { accepted } from '../fixtures/kinds';
import { sent } from '../fixtures/line';

const ANY_COUNT = anyCount([0, 1, 2]);

const requirePublished = (kind: Kind): void => {
  const json: JsonObject = JSON.parse(JSON.stringify(kind));
  accepted(json);
};

/** The reasons of the kind that no path gave. */
const unreached = (kind: Kind, reasons: string[]): string[] => {
  return Object.keys(kind.reasons).filter((reason) => {
    return !reasons.includes(reason);
  });
};

describe('a kind and its world hold', () => {
  test('a shelf is restocked, and no order is doubled', () => {
    const exploring = { ...restock(), stops: true };
    requirePublished(exploring.kind);
    const { broken, reasons } = explore(exploring);
    expect(broken).toBeNull();
    // Whoever looks at this shelf answers only what was asked.
    const spare = ['nothing_to_resolve', 'nothing_to_settle'];
    expect(unreached(exploring.kind, reasons).sort()).toEqual(spare);
    expect(reasons).toContain('stopped');
  }, 120_000);

  test('no change is made without two approvals', () => {
    const exploring = fourEyes();
    requirePublished(exploring.kind);
    const { broken, reasons } = explore(exploring);
    expect(broken).toBeNull();
    expect(unreached(exploring.kind, reasons)).toEqual([]);
  }, 120_000);

  test.each([
    [2, 3, 4, 1],
    [2, 4, 3, 1],
    [3, 2, 4, 1],
    [3, 4, 2, 1],
    [4, 2, 3, 1],
    [4, 3, 2, 1],
    [3, 3, 3, 1],
    [2, 3, 4, 3],
    [4, 3, 2, 3],
  ])(
    'any count: lead %i, silence %i, age %i, slack %i',
    (lead_time, max_silence, max_age, slack) => {
      const exploring = shelf({ lead_time, max_silence, max_age });
      const { broken, reasons } = explore({
        ...exploring,
        slack,
        world: ANY_COUNT,
      });
      expect(broken).toBeNull();
      expect(unreached(exploring.kind, reasons)).toEqual([]);
    },
    60_000
  );
});

describe('the explorer', () => {
  test('fails when it may not see every state', () => {
    const { broken } = explore({ ...restock(), limit: 100 });
    expect(broken).toEqual({ what: 'has more than 100 states', path: [] });
  });

  test('takes no world where somebody does what they may not', () => {
    const moves = () => {
      return [{ label: 'approves', sends: sent('settle', null, 'eve') }];
    };
    expect(() => {
      return explore({ ...restock(), world: { initial: null, moves } });
    }).toThrow('sends "settle" as somebody who may not');
  });

  test.each<JsonObject>([
    { '<': [{ var: 'inputs.level.recorded_at' }, { var: 'now' }] },
    { '==': [{ '-': [{ var: 'generation' }, 1] }, 1] },
  ])('takes no kind that its reduction would change: %j', (when) => {
    const at = '/machine/states/normal/on/tick/rows/0/when';
    const kind = edited('restock', { set: { [at]: when } });
    expect(() => {
      return explore({ ...restock(), kind });
    }).toThrow('cannot reduce this kind');
  });

  /** One same path, over states as they are and over the reduced ones. */
  const walkBoth = <W>(exploring: Exploring<W>, seed: number) => {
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

  test.each([1, 2, 3, 4, 5])(
    'reduces a state without changing an answer (%i)',
    (seed) => {
      walkBoth({ ...restock(), stops: true }, seed);
      walkBoth({ ...restock(), world: ANY_COUNT }, seed);
      walkBoth(fourEyes(), seed);
    },
    60_000
  );
});
