import fs from 'node:fs';
import path from 'node:path';

import { OPERATORS } from 'src/expr/operators';
import {
  canonicalJson,
  checkExpression,
  evaluate,
  ExpressionError,
  type JsonObject,
  type JsonValue,
  MAX_ITERATED_ITEMS,
  type PathShape,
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
    const list = Array.from({ length: MAX_ITERATED_ITEMS + 1 }, () => {
      return 1;
    });
    const expression = { all: [{ var: 'list' }, true] };
    expect(
      reasonOf(() => {
        return evaluate({ expression, scope: { list } });
      })
    ).toBe('list_too_long');
    expect(evaluate({ expression, scope: { list: list.slice(1) } })).toBe(true);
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

  test('refuses a wrong number of arguments and arguments outside a list', () => {
    expect(codesOf({ '<': [1] })).toEqual(['bad_arity']);
    expect(codesOf({ if: [true, 1] })).toEqual(['bad_arity']);
    expect(codesOf({ '!': true })).toEqual(['bad_arity']);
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
    expect(codesOf({ some: [list, body] })).toEqual([]);
    expect(codesOf({ some: [{ var: 'item' }, true] })).toEqual(['bad_path']);
    expect(codesOf({ some: [list, { some: [list, body] }] })).toEqual([
      'nested_iterator',
    ]);
    // An iterator over another's answer could double a value at each step.
    expect(codesOf({ some: [{ filter: [list, body] }, body] })).toEqual([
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
    expect(cost({ some: [{ var: 'memory.approvers' }, true] })).toBe(
      2 + MAX_ITERATED_ITEMS
    );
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

  test.each([Number.NaN, Number.POSITIVE_INFINITY, '\ud800'])(
    'refuses %p',
    (value) => {
      expect(() => {
        return canonicalJson({ value });
      }).toThrow(/canonical JSON/);
    }
  );
});
