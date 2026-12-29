import type { JsonObject, JsonValue, Kind } from 'src/index';

import { before } from '../explorer/canonical';
import { explore } from '../explorer/explore';
import { walkBoth } from '../explorer/lockstep';
import {
  FIRST_GENERATION,
  JUST_BEFORE,
  NOW,
  type World,
} from '../explorer/model';
import {
  edited,
  fourEyes,
  hastyShelf,
  shelf,
  stocked,
} from '../explorer/samples';
import { anyCount } from '../explorer/stock';
import { accepted } from '../fixtures/kinds';
import { sent } from '../fixtures/supervision';

const ANY_COUNT = anyCount([0, 1, 2]);

/** The reasons of a level whose limits move, and nobody moves them here. */
const LIMITS_MOVE = ['adjusted', 'gained', 'limits_disordered'];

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
    const exploring = { ...stocked(), stops: true };
    requirePublished(exploring.kind);
    const { broken, reasons } = explore(exploring);
    expect(broken).toBeNull();
    // Whoever looks at this shelf answers only what was asked, and what was sold
    // never comes back by itself.
    const spare = [
      ...LIMITS_MOVE,
      'nothing_to_resolve',
      'nothing_to_settle',
      'recovered',
    ];
    expect(unreached(exploring.kind, reasons).sort()).toEqual(spare);
    expect(reasons).toContain('stopped');
  }, 120_000);

  test('no order goes past the target, whoever errs', () => {
    const { broken, reasons } = explore(hastyShelf());
    expect(broken).toBeNull();
    expect(reasons).toEqual(expect.arrayContaining(['back', 'settled']));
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
    (correct_within, silent_for, fresh_for, slack) => {
      const exploring = shelf({ correct_within, silent_for, fresh_for });
      const { broken, reasons } = explore({
        ...exploring,
        slack,
        world: ANY_COUNT,
      });
      expect(broken).toBeNull();
      expect(unreached(exploring.kind, reasons).sort()).toEqual(LIMITS_MOVE);
    },
    60_000
  );
});

describe('the explorer', () => {
  test('fails when it may not see every state', () => {
    const { broken } = explore({ ...stocked(), limit: 100 });
    expect(broken).toEqual({ what: 'has more than 100 states', path: [] });
  });

  test('takes no world where somebody does what they may not', () => {
    const moves = () => {
      return [{ label: 'approves', sends: sent('settle', null, 'eve') }];
    };
    expect(() => {
      return explore({ ...stocked(), world: { initial: null, moves } });
    }).toThrow('sends "settle" as somebody who may not');
  });

  const ROW = '/machine/states/normal/on/tick/rows/0/when';
  const INPUT = '/inputs/0';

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
    [
      'a time of its own',
      { [ROW]: { '==': ['2026-01-01T00:00:00.000Z', 'x'] } },
    ],
    [
      'a revision',
      { [`${INPUT}/observation/revision`]: { var: 'event.input.r' } },
    ],
  ])('takes no kind that its reduction would change: %s', (what, set) => {
    const kind = edited('level', { set });
    expect(() => {
      return explore({ ...stocked(), kind });
    }).toThrow(what);
  });

  const ALL = { [`${INPUT}/pick`]: 'all' };
  const COUNTS = { var: 'inputs.level.value' };
  const OK = { '==': [{ var: 'item.status' }, 'ok'] };
  const any = (list: JsonValue, body: JsonValue) => {
    return { '>': [{ len: [{ filter: [list, body] }] }, 0] };
  };

  test.each<[string, JsonValue]>([
    ['a whole reading', any(COUNTS, { is_null: [{ var: 'item' }] })],
    ['many readings at once', { '==': [COUNTS, []] }],
    ['many readings in a list', { '==': [[COUNTS], []] }],
    [
      'many readings compared whole',
      { len: [{ set_union: [COUNTS, { filter: [COUNTS, OK] }] }] },
    ],
    [
      'many readings compared whole',
      { len: [{ distinct_by: [COUNTS, 'recorded_at'] }] },
    ],
    ['many readings kept', { filter: [COUNTS, OK] }],
    [
      'many readings compared whole',
      { len: [{ distinct_by: [COUNTS, { var: 'config.subject' }] }] },
    ],
    [
      'the first of many',
      { len: [{ distinct_by: [{ distinct_by: [COUNTS, 'value'] }, 'value'] }] },
    ],
    ['the first of many', any({ distinct_by: [COUNTS, 'value'] }, OK)],
    ['the first of many', any({ set_union: [COUNTS, COUNTS, ['value']] }, OK)],
    [
      'the status of many',
      { '==': [{ var: 'inputs.level.status' }, 'withdrawn'] },
    ],
  ])('takes no kind that reads the order of readings: %s', (what, when) => {
    const kind = edited('level', { set: { ...ALL, [ROW]: when } });
    expect(() => {
      return explore({ ...stocked(), kind });
    }).toThrow(what);
  });

  const PROPOSAL = '/memory/schema/properties/proposal';
  const OPEN = '/machine/states/idle/on/propose/rows/0/set';

  test.each<[string, JsonObject]>([
    [
      'compared with a number',
      {
        '/machine/states/proposed/on/approve/rows/0/when': {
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
      const at = '/machine/states/proposed/on/approve/rows/1/when';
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
    const level = {
      '-': [{ var: 'config.aim_at' }, { var: 'inputs.level.value.level' }],
    };
    const kind = edited('level', { set: { [at]: { generation: level } } });
    const world = {
      ...anyCount([0]),
      broken: ({ pending }: { pending: JsonObject | null }) => {
        return pending?.generation === 3 ? 'orders 3' : null;
      },
    };
    expect(explore({ ...stocked(), kind, world }).broken?.what).toBe(
      'orders 3'
    );
  });

  test('a quantity of millions goes out as it is', () => {
    const exploring = stocked();
    const config = { ...exploring.config, aim_at: 3_000_000 };
    const broken = ({ pending }: { pending: JsonObject | null }) => {
      return Number(pending?.reach) > 2_500_000 ? 'orders 3000000' : null;
    };
    const world = { ...anyCount([0]), broken };
    const verdict = explore({ ...exploring, config, world });
    expect(verdict.broken?.what).toBe('orders 3000000');
  });

  test('takes no quantity as large as a generation', () => {
    const exploring = stocked();
    const config = { ...exploring.config, aim_at: 2 ** 45 };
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
          causation: `supervision:sup_1:${last}`,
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
      '+': [{ var: 'config.correct_within' }, { var: 'config.silent_for' }],
    };
    const edit = { set: { '/machine/states/correcting/timeout/after': after } };
    const exploring = shelf({
      correct_within: 4,
      silent_for: 4,
      fresh_for: 2,
      edit,
    });
    const { broken, reasons } = explore({ ...exploring, world: ANY_COUNT });
    expect(broken).toBeNull();
    expect(reasons).toContain('correction_overdue');
  }, 60_000);

  const level = (edit: object) => {
    const observes = { stream_id: 's', value: { level: 1 }, ...edit };
    return { label: 'records', observes };
  };

  test.each([
    ['a name with two streams', [level({}), level({ stream_id: 'other' })]],
    ['two sources', [level({}), level({ name: 'other' })]],
    ['two sources', [level({}), level({ subject: 'store:2' })]],
    ['of a generation', [level({ value: { level: FIRST_GENERATION + 1 } })]],
    ['the world makes up', [level({ observed_at: before(NOW, 3) })]],
    ['observed when', [level({ observed_at: NOW })]],
    ['observed when', [level({ observed_at: '' })]],
    ['a time as taken', [{ label: 'takes', world: { taken: JUST_BEFORE } }]],
    ['not recorded now', [level({ recorded_at: JUST_BEFORE })]],
    ['a causation', [level({ causation: 'supervision:sup_1:3' })]],
    ['a revision that nobody', [level({ revision: 'r1' })]],
    ['a revision that nobody', [level({ revision: '' })]],
    ['of a time', [level({ value: { at: NOW } })]],
  ])('takes no world that its reduction would change: %s', (what, all) => {
    const moves = () => {
      return all;
    };
    expect(() => {
      return explore({ ...stocked(), world: { initial: null, moves } });
    }).toThrow(what);
  });

  test.each([1, 2, 3, 4, 5])(
    'reduces a state without changing an answer (%i)',
    (seed) => {
      walkBoth({ ...stocked(), stops: true }, seed);
      walkBoth({ ...stocked(), world: ANY_COUNT }, seed);
      walkBoth(stocked({ remove: ['/inputs/0/max_age'] }), seed);
      walkBoth(fourEyes(), seed);
    },
    60_000
  );

  test('a count from before a settle is not taken, however late', () => {
    const count = (level: number, observed_at: string) => {
      return { stream_id: 's', value: { level }, observed_at };
    };
    const settle = sent('settle', { outcome: 'done', note: '' }, 'r');
    type Late = { step: number; observed_at: string; isLeftOut: boolean };
    const initial: Late = {
      step: 0,
      observed_at: JUST_BEFORE,
      isLeftOut: false,
    };
    const world: World<Late> = {
      initial,
      moves: ({ world: late, memory: { state } }) => {
        const { step, observed_at } = late;
        const next = { ...late, step: step + 1 };
        const steps = [
          { observes: count(0, JUST_BEFORE) },
          state === 'correcting' && {
            world: { ...next, observed_at: JUST_BEFORE },
          },
          state === 'review_overdue' && { sends: settle },
          state === 'review_silent' && { observes: count(9, JUST_BEFORE) },
          { sends: sent('resolve', { note: '' }, 'r') },
          state === 'review_silent' && { observes: count(9, observed_at) },
        ];
        const move = steps[step];
        const resolves = sent('resolve', { note: '' }, 'r');
        return [
          ...(move ? [{ label: `step ${step}`, world: next, ...move }] : []),
          { label: 'resolves', sends: resolves },
        ];
      },
      follow: ({ world: late, event, result }) => {
        const { reason } = result.record.decision;
        const isLeftOut = event.type === 'tick' && reason === 'no_reading';
        return { ...late, isLeftOut: late.step === 6 && isLeftOut };
      },
      broken: ({ world: { isLeftOut } }) => {
        return isLeftOut ? 'left out' : null;
      },
    };
    expect(explore({ ...stocked(), world }).broken?.what).toBe('left out');
  }, 60_000);

  // Few walks record, after a settle, a count from before it, and let it age.
  test.each([1, 2, 3, 11, 18, 21])(
    'reads one name from the settle on, and by its age (%i)',
    (seed) => {
      const { kind } = stocked();
      const { max_age: _, ...since } = kind.inputs[0];
      const aged = {
        ...kind.inputs[0],
        name: 'aged',
        since: 'supervision_opened',
      };
      const inputs = JSON.parse(JSON.stringify([since, aged]));
      walkBoth({ ...stocked(), kind: { ...kind, inputs } }, seed);
    },
    60_000
  );
});
