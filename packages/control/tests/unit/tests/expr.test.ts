import fs from 'node:fs';
import path from 'node:path';

import { checkExpression, type PathShape } from 'src/expr/check';
import { OPERATORS } from 'src/expr/operators';
import {
  canonicalJson,
  CanonicalJsonError,
  evaluate,
  ExpressionError,
  type JsonObject,
  type JsonValue,
  MAX_LIST_ITEMS,
} from 'src/index';

type Vector = {
  name: string;
  expression: JsonValue;
  value?: JsonValue;
  error?: string;
};

const { scope, vectors }: { scope: JsonObject; vectors: Vector[] } = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, '../../../conformance/expr.json'),
    'utf-8'
  )
);

const nested = (depth: number) => {
  let value: JsonValue = 1;
  for (let level = 0; level < depth; level += 1) value = [value];
  return value;
};

const reasonOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof ExpressionError) return error.reason;
    throw error;
  }
  return undefined;
};

const roots: Record<string, PathShape> = {
  config: { min: 'leaf', roles: 'any' },
  memory: { state: 'leaf', approvers: 'leaf' },
  inputs: { level: { status: 'leaf', value: 'any' } },
  now: 'leaf',
};

const codesOf = (expression: JsonValue) => {
  return checkExpression({ expression, roots }).problems.map((problem) => {
    return problem.code;
  });
};

describe('evaluate', () => {
  test.each(vectors)('$name', ({ expression, value, error }) => {
    const run = () => {
      return evaluate({ expression, scope });
    };
    if (error === undefined) {
      expect(run()).toEqual(value);
    } else {
      expect(reasonOf(run)).toBe(error);
    }
  });

  test('refuses to iterate a list longer than the static cost assumes', () => {
    const list = Array.from({ length: MAX_LIST_ITEMS + 1 }, () => {
      return 1;
    });
    const expression = { filter: [{ var: 'list' }, true] };
    expect(
      reasonOf(() => {
        return evaluate({ expression, scope: { list } });
      })
    ).toBe('list_too_long');
    expect(evaluate({ expression, scope: { list: list.slice(1) } })).toEqual(
      list.slice(1)
    );
  });

  test('answers JSON or throws ExpressionError for every operator and argument', () => {
    const values: JsonObject = {
      nothing: null,
      yes: true,
      number: 2,
      largest: Number.MAX_VALUE,
      text: 'a',
      malformed: '\ud800',
      time: '9999-12-31T23:59:59.999Z',
      empty: [],
      mixed: [1, 'a', null, { a: 1 }],
      malformedList: ['\ud800'],
      deepList: [nested(5000)],
      object: { a: 1 },
    };
    const paths = Object.keys(values).map((path) => {
      return { var: path };
    });
    const answers = (expression: JsonValue) => {
      let value: JsonValue;
      try {
        value = evaluate({ expression, scope: values });
      } catch (error) {
        expect(error).toBeInstanceOf(ExpressionError);
        return;
      }
      expect(value).not.toBeUndefined();
      expect([Infinity, -Infinity, NaN]).not.toContain(value);
    };
    for (const [operator, { min, max }] of Object.entries(OPERATORS)) {
      for (const first of paths) {
        if (min === 1) answers({ [operator]: [first] });
        for (const second of min > 1 || max !== 1 ? paths : []) {
          answers({ [operator]: [first, second] });
          if (max === 3) answers({ [operator]: [first, second, ['a']] });
        }
      }
    }
  });

  test('stays total when operators compose', () => {
    // A linear congruential generator, so that a failure repeats.
    let seed = 20;
    const below = (limit: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % limit;
    };
    const pick = <Item>(items: Item[]) => {
      return items[below(items.length)];
    };
    const values: JsonObject = {
      nothing: null,
      yes: true,
      number: 2,
      text: 'a',
      long: 'x'.repeat(16_384),
      time: '2026-01-31T23:59:59.999Z',
      list: Array.from({ length: MAX_LIST_ITEMS }, (_item, index) => {
        return index % 7;
      }),
      rows: [
        { id: 'a', n: 1 },
        { id: 'b', n: 2 },
      ],
    };
    const leaves: JsonValue[] = [
      ...Object.keys(values).map((name) => {
        return { var: name };
      }),
      ...[true, 1, 'id', JSON.parse('1e400')],
    ];
    const operators = [...Object.keys(OPERATORS), 'if', 'and', 'or'];
    const generate = (depth: number, inItem: boolean): JsonValue => {
      if (depth === 0 || below(4) === 0) {
        return inItem && below(2) ? { var: 'item' } : pick(leaves);
      }
      if (below(5) === 0) return [generate(depth - 1, inItem)];
      if (!inItem && below(3) === 0) {
        const list = pick([{ var: 'list' }, { var: 'rows' }]);
        return { filter: [list, generate(depth - 1, true)] };
      }
      const operator = pick(operators);
      const { min } = OPERATORS[operator] ?? { min: operator === 'if' ? 3 : 2 };
      return {
        [operator]: Array.from({ length: min }, () => {
          return generate(depth - 1, inItem);
        }),
      };
    };
    const shapes = Object.fromEntries(
      Object.keys(values).map((name): [string, PathShape] => {
        return [name, 'any'];
      })
    );

    let answered = 0;
    for (let round = 0; round < 3000; round += 1) {
      const expression = generate(4, false);
      const { problems } = checkExpression({ expression, roots: shapes });
      if (problems.length > 0) continue;
      const reason = reasonOf(() => {
        const answer = evaluate({ expression, scope: values });
        expect(JSON.parse(JSON.stringify(answer))).toEqual(answer);
      });
      answered += reason === undefined ? 1 : 0;
    }
    expect(answered).toBeGreaterThan(300);
  });

  test('refuses to compare an item with no practical canonical form', () => {
    const list = Array.from({ length: MAX_LIST_ITEMS }, () => {
      return 'x'.repeat(8200);
    });
    const expression = { set_union: [[{ var: 'list' }], []] };
    expect(
      reasonOf(() => {
        return evaluate({
          expression,
          scope: { list },
        });
      })
    ).toBe('not_canonical');
  });

  test('compares at most one mebibyte of text in one operator', () => {
    const rows = (count: number) => {
      return Array.from({ length: count }, (_item, index) => {
        return { a: `${'x'.repeat(100)}${index}` };
      });
    };
    const names = Array.from({ length: 256 }, () => {
      return 'a';
    });
    const union = (count: number) => {
      return evaluate({
        expression: { set_union: [{ var: 'rows' }, [], { var: 'names' }] },
        scope: { rows: rows(count), names },
      });
    };
    expect(union(30)).toHaveLength(30);
    expect(
      reasonOf(() => {
        return union(256);
      })
    ).toBe('not_canonical');
  });

  test.each<[string, string]>([
    ['{"+":[]}', 'bad_arity'],
    ['{"if":[true]}', 'bad_arity'],
    ['{"and":true}', 'bad_arity'],
    ['1e400', 'bad_literal'],
    ['{"if":[true,-1e400,1]}', 'bad_literal'],
    ['{"==":["\\ud800","a"]}', 'bad_literal'],
    ['{"==":["\\u0000","a"]}', 'bad_literal'],
  ])('refuses %s at publication and at evaluation', (text, code) => {
    const expression: JsonValue = JSON.parse(text);
    expect(codesOf(expression)).toEqual([code]);
    expect(
      reasonOf(() => {
        return evaluate({ expression, scope });
      })
    ).toBe(code);
  });

  test('reads the vectors from a scope that meets the contract', () => {
    expect(() => {
      return canonicalJson(scope);
    }).not.toThrow();
  });

  test('refuses a path over 1024 characters', () => {
    const open: Record<string, PathShape> = { a: 'any' };
    const problemsOf = (length: number) => {
      return checkExpression({
        expression: { var: 'a.'.padEnd(length, 'b') },
        roots: open,
      }).problems;
    };
    expect(problemsOf(1024)).toEqual([]);
    expect(problemsOf(1025)).toHaveLength(1);
  });

  test('refuses a text literal over 4096 characters', () => {
    expect(codesOf('x'.repeat(4096))).toEqual([]);
    expect(codesOf('x'.repeat(4097))).toEqual(['bad_literal']);
  });

  test('reads the scope once per iterator, not once per item', () => {
    let reads = 0;
    const watched = new Proxy<JsonObject>(
      {
        list: Array.from({ length: MAX_LIST_ITEMS }, () => {
          return 1;
        }),
        other: 1,
      },
      {
        ownKeys: (target) => {
          reads += 1;
          return Reflect.ownKeys(target);
        },
      }
    );
    const expression: JsonValue = {
      filter: [{ var: 'list' }, { '==': [{ var: 'item' }, 1] }],
    };
    expect(evaluate({ expression, scope: watched })).toHaveLength(
      MAX_LIST_ITEMS
    );
    expect(reads).toBe(1);
  });

  test('binds item only in the body, over an item of the host', () => {
    const list = { var: 'list' };
    const item = { var: 'item' };
    expect(
      evaluate({
        expression: [
          item,
          { filter: [list, { '==': [item, 1] }] },
          { filter: [[item], { '==': [item, 'host'] }] },
          item,
        ],
        scope: { item: 'host', list: [1, 2] },
      })
    ).toEqual(['host', [1], ['host'], 'host']);
  });

  test('leaves the scope unchanged', () => {
    const before = structuredClone(scope);
    for (const { expression } of vectors) {
      reasonOf(() => {
        return evaluate({ expression, scope });
      });
    }
    expect(scope).toEqual(before);
  });
});

describe('checkExpression', () => {
  test.each([
    'config.min',
    'config.roles.meter',
    'inputs.level.value.qty',
    'memory.approvers',
    'inputs.level',
    'now',
  ])('accepts the path %s', (path) => {
    expect(codesOf({ var: path })).toEqual([]);
  });

  test.each([
    '',
    '.',
    '..',
    ' ',
    'config',
    'config.',
    '.config.min',
    'config..min',
    'config.min.',
    'config.min.deep',
    'config.max',
    'config.Min',
    'config.min ',
    ' config.min',
    'config/min',
    'config[min]',
    'Config.min',
    'memory',
    'memory.other',
    'memory.approvers.0',
    'memory.__proto__',
    'memory.constructor',
    'inputs',
    'inputs.level.valu',
    'inputs.level.status.x',
    'inputs.other.value',
    'inputs.level.value.',
    'inputs.level.value..qty',
    'now.x',
    'later',
    'item',
    'item.n',
    '__proto__',
    'toString',
  ])('refuses the path %j', (path) => {
    expect(codesOf({ var: path })).toEqual(['bad_path']);
  });

  test.each<[string, JsonValue]>([
    ['a number', { var: 1 }],
    ['null', { var: null }],
    ['a default value', { var: ['config.min', 0] }],
    ['a list of one', { var: ['config.min'] }],
    ['a computed path', { var: { if: [true, 'config.min', 'now'] } }],
  ])('refuses var with %s', (_name, expression) => {
    expect(codesOf(expression)).toEqual(['bad_path']);
  });

  test('refuses every malformed expression an evaluation would refuse', () => {
    const malformed = vectors.filter((vector) => {
      return vector.error === 'unknown_operator';
    });
    expect(malformed.length).toBeGreaterThan(0);
    for (const { expression } of malformed) {
      expect(codesOf(expression)).toEqual(['unknown_operator']);
    }
  });

  test('refuses arguments outside a list', () => {
    expect(codesOf({ '!': true })).toEqual(['bad_arity']);
  });

  /** The operators by the fewest and the most arguments they take. */
  const ARITIES: [number, number, string[]][] = [
    [1, 1, ['!', 'is_null', 'len']],
    [1, Infinity, ['and', 'or']],
    [2, 2, ['==', '!=', '<', '<=', '>', '>=', '-', 'in', 'append']],
    [2, 2, ['time_add', 'distinct_by', 'filter']],
    [2, 3, ['set_difference', 'set_intersection', 'set_union']],
    [2, Infinity, ['+']],
    [3, 3, ['if']],
  ];

  test.each(ARITIES)('takes %d to %d arguments in %j', (min, max, names) => {
    for (const operator of names) {
      const taken = [0, 1, 2, 3, 4, 5].filter((length) => {
        return codesOf({ [operator]: Array(length).fill(1) }).length === 0;
      });
      const expected = [0, 1, 2, 3, 4, 5].filter((length) => {
        return length >= min && length <= max;
      });
      expect({ operator, taken }).toEqual({ operator, taken: expected });
    }
  });

  test('knows how many arguments every operator takes', () => {
    const names = ARITIES.flatMap(([, , operators]) => {
      return operators;
    });
    expect(names).toEqual(expect.arrayContaining(Object.keys(OPERATORS)));
  });

  test('reaches a problem at any depth and says where it is', () => {
    const expression = {
      and: [true, { '<': [{ var: 'config.min' }, { var: 'config.max' }] }],
    };
    expect(checkExpression({ expression, roots }).problems).toEqual([
      expect.objectContaining({ code: 'bad_path', at: '/and/1/</1' }),
    ]);
  });

  test('item exists only in the body of an iterator, and iterators do not nest', () => {
    const list = { var: 'memory.approvers' };
    const body = { '==': [{ var: 'item' }, 'a'] };
    expect(codesOf({ filter: [list, body] })).toEqual([]);
    expect(codesOf({ filter: [{ var: 'item' }, true] })).toEqual(['bad_path']);
    expect(codesOf({ filter: [list, { filter: [list, body] }] })).toEqual([
      'nested_iterator',
    ]);
    // An iterator over another's answer could double a value at each step.
    expect(codesOf({ filter: [{ filter: [list, body] }, body] })).toEqual([
      'nested_iterator',
    ]);
    expect(codesOf({ '>': [{ len: [{ filter: [list, body] }] }, 1] })).toEqual(
      []
    );
  });

  test('costs one per node and the item limit times the body of an iterator', () => {
    const cost = (expression: JsonValue) => {
      return checkExpression({ expression, roots }).cost;
    };
    expect(cost(1)).toBe(1);
    expect(cost({ '<': [{ var: 'config.min' }, 2] })).toBe(3);
    expect(cost({ filter: [{ var: 'memory.approvers' }, true] })).toBe(
      2 + MAX_LIST_ITEMS
    );
    for (const operator of [
      'set_union',
      'set_difference',
      'set_intersection',
    ]) {
      expect(cost({ [operator]: [[], []] })).toBe(2 + 4096);
    }
    expect(cost({ distinct_by: [[], 'id'] })).toBe(2 + 4096);
  });

  test('checks a list as long as a kind can hold', () => {
    const expression = Array.from({ length: 200_000 }, () => {
      return 1;
    });
    expect(checkExpression({ expression, roots }).cost).toBe(200_001);
  });

  test('accepts 32 levels and refuses 33', () => {
    const notTimes = (times: number) => {
      let expression: JsonValue = true;
      for (let level = 0; level < times; level += 1) {
        expression = { '!': [expression] };
      }
      return expression;
    };
    expect(codesOf(notTimes(31))).toEqual([]);
    expect(codesOf(notTimes(32))).toEqual(['too_deep']);
  });

  test('refuses an expression deeper than the limit without exhausting the stack', () => {
    let expression: JsonValue = true;
    for (let depth = 0; depth < 50_000; depth += 1) {
      expression = { '!': [expression] };
    }
    expect(codesOf(expression)).toEqual(['too_deep']);
  });
});

describe('canonicalJson', () => {
  test('orders keys by UTF-16 code unit and formats numbers as RFC 8785', () => {
    expect(
      canonicalJson({
        '\u20ac': 1,
        '\r': 2,
        '1': 3,
        '\u{1f600}': 4,
        '\ufb33': 5,
        numbers: [333333333.3333333, 1e30, 4.5, 2e-3, 1e-27, -0],
      })
    ).toBe(
      '{"\\r":2,"1":3,"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27,0],"\u20ac":1,"\u{1f600}":4,"\ufb33":5}'
    );
  });

  test('writes at most one mebibyte of text, however it is made up', () => {
    const limit = 2 ** 20;
    expect(canonicalJson('x'.repeat(limit - 2))).toHaveLength(limit);
    for (const value of [
      'x'.repeat(limit - 1),
      Array.from({ length: limit / 2 }, () => {
        return 1;
      }),
      { ['x'.repeat(limit)]: 1 },
    ]) {
      expect(() => {
        return canonicalJson(value);
      }).toThrow(/canonical JSON has at most/);
    }
  });

  test('measures a text and a path before writing them out', () => {
    // Escaped, this text is longer than any string the engine can hold.
    const huge = '\0'.repeat(90_000_000);
    expect(() => {
      return canonicalJson(huge);
    }).toThrow(/canonical JSON has at most/);
    expect(codesOf({ var: huge })).toEqual(['bad_path']);
    expect(codesOf({ var: 'now'.padEnd(150_000_000, '.') })).toEqual([
      'bad_path',
    ]);
  });

  test('nests at most 64 levels, however deep the value is', () => {
    expect(canonicalJson(nested(64))).toBe(
      `${'['.repeat(64)}1${']'.repeat(64)}`
    );
    for (const depth of [65, 100_000]) {
      expect(() => {
        return canonicalJson(nested(depth));
      }).toThrow(/canonical JSON nests/);
    }
  });

  test.each([Number.NaN, Number.POSITIVE_INFINITY, '\ud800', '\u0000'])(
    'refuses %p',
    (value) => {
      expect(() => {
        return canonicalJson({ value });
      }).toThrow(CanonicalJsonError);
    }
  );
});
