import type { JsonObject, Kind } from 'src/index';

import { canonicalOf } from '../explorer/canonical';
import { explore, nextOf, opening } from '../explorer/explore';
import {
  type Exploring,
  FIRST_GENERATION,
  type World,
} from '../explorer/model';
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

  const ROW = '/machine/states/normal/on/tick/rows/0/when';
  const INPUT = '/inputs/0';
  const LEVEL = { var: 'inputs.level.value.qty' };

  test.each<[string, JsonObject]>([
    [
      'recorded_at',
      { [ROW]: { '<': [{ var: 'inputs.level.recorded_at' }, 'x'] } },
    ],
    ['now', { [ROW]: { '<': [{ var: 'now' }, '2027-01-01T00:00:00.000Z'] } }],
    ['entered_at', { [ROW]: { '==': [{ var: 'memory.entered_at' }, 'x'] } }],
    ['inputs.level', { [ROW]: { is_null: [{ var: 'inputs.level' }] } }],
    ['value.generation', { [ROW]: { var: 'inputs.level.value.generation' } }],
    ['generations', { [ROW]: { '>': [{ var: 'generation' }, 6] } }],
    ['generations', { [ROW]: { '>': [{ var: 'memory.open_action' }, 6] } }],
    ['a time of its own', { [ROW]: { '<': [LEVEL, { time_add: ['x', 1] }] } }],
    [
      'a time of its own',
      { [ROW]: { '==': ['2026-01-01T00:00:00.000Z', 'x'] } },
    ],
    ['many readings', { [`${INPUT}/pick`]: 'all' }],
    ['the age of', { [`${INPUT}/age_from`]: 'observed' }],
    ['a revision', { [`${INPUT}/observation/revision`]: 'r1' }],
  ])('takes no kind that its reduction would change: %s', (what, set) => {
    const kind = edited('restock', { set });
    expect(() => {
      return explore({ ...restock(), kind });
    }).toThrow(what);
  });

  test('takes no kind with two inputs of one name', () => {
    const { kind } = restock();
    const twice = { ...kind.inputs[0], name: 'again' };
    expect(() => {
      const inputs = [...kind.inputs, twice];
      return explore({ ...restock(), kind: { ...kind, inputs } });
    }).toThrow('two inputs of one name');
  });

  const PROPOSAL = '/memory/schema/properties/proposal';
  const OPEN = '/machine/states/idle/on/propose/rows/0/set';

  test.each<[string, JsonObject]>([
    [
      'compared with a number',
      {
        '/machine/states/proposed/on/approve/refuse/0/when': {
          '==': [{ var: 'memory.proposal' }, 5],
        },
      },
    ],
    [
      'written by an operator',
      {
        '/machine/states/idle/on/tick/rows/0/set': {
          proposal: { '+': [1000, 0] },
        },
      },
    ],
    [
      'kept from what was sent',
      {
        '/memory/schema/properties/last': { type: 'integer' },
        '/machine/states/review/on/settle/rows/0/set': {
          last: { var: 'event.input.proposal' },
        },
      },
    ],
    [
      'kept in a list',
      {
        '/memory/schema/properties/seen': { type: 'array' },
        [`${OPEN}/seen`]: [{ var: 'generation' }],
      },
    ],
    ['bounded', { [PROPOSAL]: { type: 'integer', maximum: 6 } }],
    [
      'copied',
      {
        '/memory/schema/properties/kept': { type: 'integer' },
        [`${OPEN}/kept`]: { var: 'memory.proposal' },
      },
    ],
    [
      'written as a number',
      { '/machine/states/idle/on/tick/rows/0/set': { proposal: 5 } },
    ],
    ['counted', { [`${OPEN}/proposal`]: { '+': [{ var: 'generation' }, 1] } }],
  ])('takes no kind where a generation is %s', (_, set) => {
    expect(() => {
      return explore(fourEyes({ set }));
    }).toThrow('cannot reduce');
  });

  test.each<[string, JsonObject]>([
    ['proposal', { proposal: 5 }],
    ['count', { count: FIRST_GENERATION + 1 }],
  ])(
    'takes no world that confuses a generation and a number: %s',
    (_, input) => {
      // The proposal is a generation, and the count is not.
      const at = '/machine/states/proposed/on/approve/refuse/1/when';
      const isMany = { '>': [{ var: 'event.input.count' }, 5] };
      const moves = () => {
        return [{ label: 'approves', sends: sent('approve', input, 'bia') }];
      };
      const world = { initial: null, moves };
      expect(() => {
        return explore({ ...fourEyes({ set: { [at]: isMany } }), world });
      }).toThrow('the number sent as event.input.');
    }
  );

  test('a quantity goes out as it is, whatever its name', () => {
    const at = '/machine/states/normal/on/tick/rows/0/action';
    const qty = {
      '-': [{ var: 'config.target' }, { var: 'inputs.level.value.qty' }],
    };
    const kind = edited('restock', { set: { [at]: { generation: qty } } });
    const world = {
      ...anyCount([0]),
      broken: ({ pending }: { pending: JsonObject | null }) => {
        return pending?.generation === 3 ? 'orders 3' : null;
      },
    };
    expect(explore({ ...restock(), kind, world }).broken?.what).toBe(
      'orders 3'
    );
  });

  test('a quantity of millions goes out as it is', () => {
    const exploring = restock();
    const config = { ...exploring.config, target: 3_000_000 };
    const broken = ({ pending }: { pending: JsonObject | null }) => {
      return Number(pending?.order_qty) > 2_500_000 ? 'orders 3000000' : null;
    };
    const world = { ...anyCount([0]), broken };
    const verdict = explore({ ...exploring, config, world });
    expect(verdict.broken?.what).toBe('orders 3000000');
  });

  test('takes no quantity as large as a generation', () => {
    const exploring = restock();
    const config = { ...exploring.config, target: 2 ** 45 };
    expect(() => {
      return explore({ ...exploring, config, world: anyCount([0]) });
    }).toThrow('a quantity as large');
  });

  test.each<[string, (proposal: number) => JsonObject]>([
    [
      'a key',
      (proposal) => {
        return { [proposal]: true };
      },
    ],
    [
      'a text',
      (proposal) => {
        return { name: `change-${proposal}` };
      },
    ],
  ])('takes no world that hides a generation in %s', (_, hide) => {
    const world: World<JsonObject> = {
      initial: {},
      moves: () => {
        const sends = sent('propose', { change: 'x' }, 'ana');
        return [{ label: 'proposes', sends }];
      },
      follow: ({ result }) => {
        return hide(result.record.generation);
      },
    };
    expect(() => {
      return explore({ ...fourEyes(), world });
    }).toThrow('a generation in a key or in a text');
  });

  test('the effect of the last change does not confirm this one', () => {
    type Replay = { last: number; current: number; isFooled: boolean };
    const initial: Replay = { last: 0, current: 0, isFooled: false };
    const world: World<Replay> = {
      initial,
      moves: ({ world: { last }, memory }) => {
        const proposal = Number(memory.proposal) || FIRST_GENERATION;
        const observes = {
          stream_id: 's',
          name: 'change.applied',
          value: {},
          causation: `line:line_1:${last}`,
        };
        return [
          { label: 'proposes', sends: sent('propose', { change: 'x' }, 'ana') },
          {
            label: 'bia approves',
            sends: sent('approve', { proposal }, 'bia'),
          },
          {
            label: 'caio approves',
            sends: sent('approve', { proposal }, 'caio'),
          },
          {
            label: 'settles',
            sends: sent('settle', { outcome: 'done' }, 'bia'),
          },
          ...(last ? [{ label: 'records the last effect', observes }] : []),
        ];
      },
      follow: ({ world: now, result: { action, record } }) => {
        const { generation, decision } = record;
        if (decision.reason === 'executed') return { ...now, isFooled: true };
        return action
          ? { ...now, last: now.current, current: generation }
          : now;
      },
      broken: ({ world: { isFooled } }) => {
        return isFooled ? 'confirmed by the last change' : null;
      },
    };
    const { broken, reasons } = explore({ ...fourEyes(), world });
    expect(broken).toBeNull();
    expect(reasons).toContain('settled');
  }, 60_000);

  test('a deadline of two durations is reached', () => {
    const after = {
      '+': [{ var: 'config.lead_time' }, { var: 'config.max_silence' }],
    };
    const edit = { set: { '/machine/states/ordered/timeout/after': after } };
    const exploring = shelf({ lead_time: 4, max_silence: 4, max_age: 2, edit });
    const { broken, reasons } = explore({ ...exploring, world: ANY_COUNT });
    expect(broken).toBeNull();
    expect(reasons).toContain('delivery_overdue');
  }, 60_000);

  const level = (edit: object) => {
    const observes = { stream_id: 's', value: { qty: 1 }, ...edit };
    return { label: 'records', observes };
  };

  test.each([
    ['a name with two streams', [level({}), level({ stream_id: 'other' })]],
    ['two sources', [level({}), level({ name: 'other' })]],
    ['two sources', [level({}), level({ subject: 'store:2' })]],
    ['of a generation', [level({ value: { qty: FIRST_GENERATION + 1 } })]],
    ['observed when', [level({ observed_at: '2026-01-01T10:00:02.000Z' })]],
    ['a causation', [level({ causation: 'line:line_1:3' })]],
    ['of a time', [level({ value: { at: '2026-01-01T10:00:02.000Z' } })]],
  ])('takes no world that its reduction would change: %s', (what, all) => {
    const moves = () => {
      return all;
    };
    expect(() => {
      return explore({ ...restock(), world: { initial: null, moves } });
    }).toThrow(what);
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
