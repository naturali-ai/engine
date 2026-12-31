import { evaluate } from 'src/expr/evaluate';
import { audit, type JsonValue, validateKind } from 'src/index';

import { historyOf } from '../fixtures/history';
import { change, LEVEL_CONFIG } from '../fixtures/kinds';
import { at, reading, withdrawal } from '../fixtures/supervision';

const listOf = (item: JsonValue) => {
  return (length: number): JsonValue => {
    return Array(length).fill(item);
  };
};

const names = (length: number): string[] => {
  return Array.from({ length }, (_, index) => {
    return `n${index}`;
  });
};

const mapOf = (value: JsonValue) => {
  return (length: number): JsonValue => {
    return Object.fromEntries(
      names(length).map((name) => {
        return [name, value];
      })
    );
  };
};

const text = (length: number): JsonValue => {
  return 'a'.repeat(length);
};

const itself = (value: number): JsonValue => {
  return value;
};

const EXIT = { status: 'OK', reason: 'level_ok', to: 'normal' };
const ROW = { id: 'r', when: true, ...EXIT };
const INPUT = {
  name: 'level',
  observation: { subject: 'x', name: 'level' },
  observer: 'meter',
  since: 'supervision_opened',
  pick: 'latest',
  value: {},
};
const NORMAL = '/machine/states/normal';
const TICK = `${NORMAL}/on/tick`;
const FIELD = '/config/properties/x';

/**
 * What a version answers, so the numbers are written here and not imported: the
 * fewest, where there is a fewest, and the most.
 */
const FORMAT: [string, (size: number) => JsonValue, number | null, number][] = [
  ['/version', itself, 1, 2_147_483_647],
  ['/key', text, 1, 64],
  ['/config_invariants', listOf(true), null, 128],
  ['/roles', mapOf({ class: 'executor' }), null, 64],
  ['/roles/reviewer/events', names, 1, 64],
  ['/events', mapOf({}), null, 64],
  ['/statuses', names, null, 64],
  ['/reasons', mapOf('a'), null, 1024],
  ['/reasons/settled', text, 1, 1024],
  ['/inputs', listOf(INPUT), null, 16],
  ['/inputs/0/name', text, 1, 64],
  ['/inputs/0/observation/name', text, 1, 128],
  ['/memory/initial', mapOf(1), null, 256],
  ['/machine/states', mapOf({ meaning: 'rests', on: {} }), null, 64],
  ['/machine/default', mapOf({ rows: [ROW] }), null, 64],
  [`${NORMAL}/on`, mapOf({ rows: [ROW] }), null, 64],
  [`${NORMAL}/confirm`, listOf(ROW), null, 128],
  [`${TICK}/needs`, names, null, 16],
  [`${TICK}/rows`, listOf(ROW), 1, 128],
  [`${TICK}/rows/0/id`, text, 1, 64],
  [`${TICK}/rows/0/action`, mapOf(1), null, 256],
  [`${TICK}/rows/0/set`, mapOf(1), null, 256],
  [`${FIELD}/title`, text, 1, 1024],
  [`${FIELD}/description`, text, 1, 1024],
  [`${FIELD}/enum`, listOf(1), 1, 256],
  [`${FIELD}/properties`, mapOf({}), null, 256],
  [`${FIELD}/required`, names, null, 256],
];

describe('the bound of a memory', () => {
  const refused = (schema: JsonValue) => {
    const set = {
      '/memory/schema/properties': { t: schema },
      '/memory/schema/required': [],
      '/memory/initial': {},
    };
    const { problems } = validateKind(change({ kind: 'level', set }));
    return problems.some(({ at }) => {
      return at === '/memory/schema';
    });
  };
  const text = (maxLength: number) => {
    return { type: 'string', maxLength };
  };

  // `{"t":""}` is 8 bytes, and a code point takes 6 at most.
  const most = Math.floor((262_144 - 8) / 6);

  test('is 262,144 bytes of its longest canonical JSON', () => {
    expect(refused(text(most))).toBe(false);
    expect(refused(text(most + 1))).toBe(true);
  });

  test.each<[string, JsonValue]>([
    ['any value', {}],
    ['a type that may be text', { type: ['integer', 'string'] }],
    ['an open object', { type: 'object', properties: {} }],
    ['a list of any item', { type: 'array', maxItems: 1 }],
  ])('refuses %s', (_, schema) => {
    expect(refused(schema)).toBe(true);
  });

  test.each<[string, JsonValue]>([
    ['one of few values', { enum: ['a', null] }],
    ['a constant', { const: 'a' }],
    ['a closed object', { type: 'object', additionalProperties: false }],
    ['a list that holds nothing', { type: 'array', maxItems: 0 }],
    ['a number, or null', { type: ['number', 'null'] }],
  ])('accepts %s', (_, schema) => {
    expect(refused(schema)).toBe(false);
  });
});

describe('the limits of the version', () => {
  const refusedAt = (at: string, value: JsonValue) => {
    const kind = change({ kind: 'level', set: { [at]: value } });
    return validateKind(kind)
      .problems.filter(({ code }) => {
        return code === 'bad_format';
      })
      .map((problem) => {
        return problem.at;
      });
  };

  test.each(FORMAT)('%s', (at, sized, fewest, most) => {
    expect(refusedAt(at, sized(most))).toEqual([]);
    expect(refusedAt(at, sized(most + 1))).toEqual([at]);
    if (fewest === null) return;
    expect(refusedAt(at, sized(fewest))).toEqual([]);
    expect(refusedAt(at, sized(fewest - 1))).toEqual([at]);
  });

  const TYPES = ['array', 'boolean', 'integer', 'null'];

  test.each<[string, JsonValue, JsonValue]>([
    ['minItems', 0, -1],
    ['maxItems', 0, -1],
    ['minLength', 0, -1],
    ['maxLength', 0, -1],
    ['type', ['string'], []],
    ['type', [...TYPES, 'number', 'object', 'string'], ['any']],
  ])('the %s of a schema', (keyword, least, under) => {
    const at = `${FIELD}/${keyword}`;
    expect(refusedAt(at, least)).toEqual([]);
    expect(refusedAt(at, under)).toEqual([expect.stringMatching(`^${at}`)]);
  });

  test.each(['subject', 'revision'])(
    'the nodes that every %s visits together',
    (part) => {
      const problemsOf = (length: number) => {
        const place = `/inputs/0/observation/${part}`;
        const set = { [place]: listOf(1)(length) };
        return validateKind(change({ kind: 'level', set })).problems;
      };
      // The list is a node too.
      expect(problemsOf(65_535)).toEqual([]);
      expect(problemsOf(65_536)).toMatchObject([
        { code: 'too_costly', at: '/inputs' },
      ]);
    }
  );

  test('the nodes that the config visits, with the seconds of every time_add', () => {
    // What the memory starts with, the deadlines and the list are the others.
    const set = { '/config_invariants': [listOf(1)(65_527)] };
    const due = { time_add: ['2026-01-01T00:00:00.000Z', 1] };
    const at = `${TICK}/rows/0/action/due`;
    const problemsOf = (edit: Record<string, JsonValue>) => {
      return validateKind(change({ kind: 'level', set: edit })).problems;
    };
    expect(problemsOf(set)).toEqual([]);
    expect(problemsOf({ ...set, [at]: due })).toMatchObject([
      { code: 'too_costly', at: '/config' },
    ]);
  });

  test.each(['distinct_by', 'set_difference', 'set_intersection', 'set_union'])(
    '%s takes at most 256 keys',
    (operator) => {
      const problemsWith = (count: number) => {
        const keys = Array.from({ length: count }, (_, index) => {
          return `k${index}`;
        });
        const lists = operator === 'distinct_by' ? [[]] : [[], []];
        const node = { is_null: [{ [operator]: [...lists, keys] }] };
        const set = { '/config_invariants': [node] };
        return validateKind(change({ kind: 'level', set })).problems;
      };
      expect(problemsWith(256)).toEqual([]);
      expect(problemsWith(257)).toMatchObject([{ code: 'bad_literal' }]);
    }
  );

  test.each<[string, JsonValue, boolean]>([
    ['a list of 256', { type: 'array', maxItems: 256 }, true],
    ['a list of 257', { type: 'array', maxItems: 257 }, false],
    [
      'a list of unbounded lists',
      { type: 'array', maxItems: 1, items: { type: 'array' } },
      false,
    ],
    ['no list, with maxItems 257', { type: 'string', maxItems: 257 }, true],
    ['untyped, with maxItems 257', { maxItems: 257 }, true],
  ])('the config schema: %s', (_, schema, isTaken) => {
    const set = { '/config/properties/tags': schema };
    const { problems } = validateKind(change({ kind: 'level', set }));
    expect(problems.length === 0).toBe(isTaken);
  });

  const TIME = '2026-01-01T00:00:00.000Z';
  const HALF = 'a'.repeat(524_286);

  test.each<[string, JsonValue, JsonValue, string]>([
    [
      'the items of a list',
      { len: [listOf(1)(256)] },
      { len: [listOf(1)(257)] },
      'list_too_long',
    ],
    [
      'the characters that a set operator compares',
      { set_union: [[{ var: 'half' }], [{ var: 'half' }]] },
      { set_union: [[{ var: 'half' }, 1], [{ var: 'half' }]] },
      'not_canonical',
    ],
    [
      'the seconds a time is moved forward',
      { time_add: [TIME, 1_000_000_000] },
      { time_add: [TIME, 1_000_000_001] },
      'type_mismatch',
    ],
    [
      'the seconds a time is moved back',
      { time_add: [TIME, -1_000_000_000] },
      { time_add: [TIME, -1_000_000_001] },
      'type_mismatch',
    ],
  ])('%s', (_name, most, over, reason) => {
    const answer = (expression: JsonValue) => {
      return () => {
        return evaluate({ expression, scope: { half: HALF } });
      };
    };
    expect(answer(most)).not.toThrow();
    expect(answer(over)).toThrow(expect.objectContaining({ reason }));
  });
});

describe('the limits together', () => {
  const kindWith = (length: number) => {
    const others = names(length - 1).map((name) => {
      const observation = { subject: 'store:1', name };
      return { ...INPUT, name, observation, pick: 'all' };
    });
    const level = { ...INPUT, observation: { subject: 'store:1', name: 'n' } };
    const set = { '/inputs': [level, ...others] };
    return validateKind(change({ kind: 'level', set })).kind;
  };

  const idOf = (prefix: string, place: number): string => {
    return `${prefix}_${String(place).padStart(64, '0')}`;
  };

  test('a step records, and an audit redoes, as much as a kind may ask for', async () => {
    let length = 1;
    while (kindWith(length + 1)) length += 1;
    const kind = kindWith(length);
    if (!kind) throw new Error('the kind was refused');
    const readings = kind.inputs.flatMap(({ observation: { name } }, input) => {
      return Array.from({ length: 64 }, (_, stream) => {
        const place = input * 64 + stream;
        return reading({
          name,
          observation_id: idOf('obs', place),
          stream_id: idOf('stream', place),
          recorded_at: at(1),
          withdrawn_by: withdrawal(2, idOf('back', place)),
        });
      });
    });
    const { header, entries } = historyOf({
      kind,
      config: LEVEL_CONFIG,
      moves: [{ now: at(2), readings }],
    });
    const named = entries[0].record.inputs.flatMap(({ candidates }) => {
      return candidates;
    });
    expect(named).toHaveLength(length * 64);
    const verified = { verified: true, diverged: null, unverifiable: [] };
    expect(await audit({ header, entries })).toEqual(verified);
  });
});
