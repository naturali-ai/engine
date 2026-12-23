import fs from 'node:fs';
import path from 'node:path';

import {
  authorize,
  canonicalJson,
  type JsonObject,
  type JsonValue,
  type Kind,
  validateConfig,
  validateKind,
} from 'src/index';

type Refusal = {
  name: string;
  kind: string;
  set?: Record<string, JsonValue>;
  remove?: string[];
  problem: { code: string; at: string };
};

const readJson = (file: string) => {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, '../../../conformance', file), 'utf-8')
  );
};

const kindJson = (name: string): JsonObject => {
  return readJson(`kinds/${name}.json`);
};

const refusals: Refusal[] = readJson('kind-refusals.json');

/** The object or list that holds what a pointer names, and its last step. */
const locate = (root: JsonObject, pointer: string) => {
  const steps = pointer.split('/').slice(1);
  const last = (steps.pop() ?? '').replace('~1', '/').replace('~0', '~');
  let holder = root;
  for (const step of steps) {
    const next = (holder[step] ??= {});
    holder = next as JsonObject;
  }
  return { holder, last };
};

const change = (args: {
  kind: string;
  set?: Record<string, JsonValue>;
  remove?: string[];
}): JsonObject => {
  const kind = kindJson(args.kind);
  for (const [pointer, value] of Object.entries(args.set ?? {})) {
    const { holder, last } = locate(kind, pointer);
    holder[last] = value;
  }
  for (const pointer of args.remove ?? []) {
    const { holder, last } = locate(kind, pointer);
    delete holder[last];
  }
  return kind;
};

const found = (kind: JsonValue) => {
  return validateKind(kind).problems.map(({ code, at }) => {
    return { code, at };
  });
};

const accepted = (json: JsonValue): Kind => {
  const { kind, problems } = validateKind(json);
  expect(problems).toEqual([]);
  if (!kind) throw new Error('the kind was refused');
  return kind;
};

const bind = (id: string, type = 'user') => {
  return [{ type, id }];
};

const RESTOCK_CONFIG = {
  subject: 'store:1',
  min: 5,
  restock_level: 10,
  target: 20,
  lead_time: 3600,
  max_silence: 600,
  roles: {
    meter: bind('m', 'service'),
    buyer: bind('b', 'agent'),
    reviewer: bind('r'),
    provisioner: bind('p'),
  },
};

const FOUR_EYES_CONFIG = {
  subject: 'repo:1',
  n: 2,
  ttl: 60,
  confirm_within: 60,
  roles: {
    proposer: bind('ana'),
    approver: [...bind('ana'), ...bind('bia')],
    executor: bind('x', 'agent'),
    meter: bind('m', 'service'),
    provisioner: bind('p'),
  },
};

describe('validateKind', () => {
  test.each(['restock', 'four-eyes'])('accepts %s', (name) => {
    accepted(kindJson(name));
  });

  test.each(refusals)('refuses $name', ({ problem, ...edit }) => {
    expect(found(change(edit))).toContainEqual(problem);
    expect(validateKind(change(edit)).kind).toBeNull();
  });

  test('every refusal says what is wrong', () => {
    for (const { problem, ...edit } of refusals) {
      const { problems } = validateKind(change(edit));
      const said = problems.find(({ at }) => {
        return at === problem.at;
      });
      expect(said?.message).toMatch(/\w/);
    }
  });

  test('refuses both kinds when no person can settle', () => {
    const settle = ['/machine/default/settle', '/events/settle'];
    const restock = change({
      kind: 'restock',
      set: { '/roles/reviewer/events': ['resolve'] },
      remove: [...settle, '/machine/states/review_overdue/on/settle'],
    });
    const fourEyes = change({
      kind: 'four-eyes',
      set: { '/roles/approver/events': ['approve'] },
      remove: [...settle, '/machine/states/review/on/settle'],
    });
    expect(found(restock)).toContainEqual({
      code: 'bad_settle',
      at: '/machine/states/review_overdue',
    });
    expect(found(fourEyes)).toContainEqual({
      code: 'bad_settle',
      at: '/machine/states/review',
    });
  });

  test('a kind with no inputs names no needs', () => {
    const states = '/machine/states';
    accepted(
      change({
        kind: 'four-eyes',
        set: { '/inputs': [] },
        remove: [
          `${states}/executing/confirm`,
          `${states}/executing/on/tick/on_missing`,
          ...['idle', 'proposed', 'executing', 'review'].map((state) => {
            return `${states}/${state}/on/tick/needs`;
          }),
        ],
      })
    );
  });

  test.each<JsonValue>([1, 10 ** 9, { var: 'memory.open_action' }])(
    'accepts a deadline of %j',
    (after) => {
      accepted(
        change({
          kind: 'restock',
          set: { '/machine/states/ordered/timeout/after': after },
        })
      );
    }
  );

  test.each(['tick', 'resolve'])('a confirm of %s that ends', (event) => {
    const state = (to: string) => {
      const status = event === 'tick' ? 'OK' : 'WAIT';
      const row = { id: 'c', when: { '==': [1, 1] }, status };
      return {
        confirm: { [event]: [{ ...row, reason: 'in_review', to }] },
        on: {
          tick: {
            needs: [],
            rows: [{ id: 'o', when: true, status: 'OK', reason: 'level_ok' }],
          },
        },
      };
    };
    const states = '/machine/states';
    accepted(
      change({
        kind: 'restock',
        set: { [`${states}/pa`]: state('pb'), [`${states}/pb`]: state('pa') },
      })
    );
  });

  test('a long name with many mistakes inside is refused in little space', () => {
    const rows = Array.from({ length: 3000 }, () => {
      return {};
    });
    const state = { on: {}, confirm: { tick: rows } };
    const kind = change({ kind: 'restock' });
    const states = { ['/'.repeat(30_000)]: state };
    const machine = { initial: 'a', states };
    expect(validateKind({ ...kind, machine }).problems.length).toBeLessThan(4);
  });

  test('two waits that a person ends', () => {
    const states = '/machine/states';
    const state = (to: string) => {
      const row = { id: 'o', when: true, status: 'WAIT', reason: 'in_review' };
      return {
        on: {
          tick: { needs: [], rows: [{ ...row, to }] },
          resolve: {
            rows: [{ ...row, status: 'OK', reason: 'resolved', to: 'normal' }],
          },
        },
      };
    };
    accepted(
      change({
        kind: 'restock',
        set: { [`${states}/pa`]: state('pb'), [`${states}/pb`]: state('pa') },
      })
    );
  });

  test('keeps the extension and ignores what is in it', () => {
    accepted(change({ kind: 'restock', set: { '/x': { any: [1] } } }));
  });

  test('refuses a handler that costs too much', () => {
    const row = (index: number): JsonObject => {
      return {
        id: `row-${index}`,
        when: { some: [[], { '==': [{ var: 'item.a' }, 1] }] },
        status: 'OK',
        reason: 'level_ok',
      };
    };
    const at = '/machine/states/normal/on/tick';
    const rows = Array.from({ length: 127 }, (_, index) => {
      return row(index);
    });
    const kind = change({
      kind: 'restock',
      set: { [`${at}/rows`]: [...rows, { ...row(127), when: true }] },
    });
    expect(found(kind)).toEqual([{ code: 'too_costly', at }]);
  });

  test('refuses a kind over 256 KiB', () => {
    const kind = change({
      kind: 'restock',
      set: { '/x': 'é'.repeat(130 * 1024) },
    });
    expect(found(kind)).toEqual([{ code: 'too_large', at: '' }]);
  });

  test('accepts exactly 256 KiB', () => {
    const sized = (length: number) => {
      return change({ kind: 'restock', set: { '/x': 'a'.repeat(length) } });
    };
    const room = 256 * 1024 - canonicalJson(sized(0)).length;
    accepted(sized(room));
    expect(found(sized(room + 1))).toEqual([{ code: 'too_large', at: '' }]);
  });

  test('reads a kind with inputs as one that needs a clock', () => {
    const kind = change({
      kind: 'restock',
      set: { '/events/tick': { class: 'actor' } },
      remove: ['blind', 'ordered'].map((state) => {
        return `/machine/states/${state}/timeout`;
      }),
    });
    expect(found(kind)).toContainEqual({ code: 'bad_clock', at: '/events' });
  });

  test.each<JsonValue>([
    null,
    1,
    'x',
    [],
    {},
    { format: 'kind/1' },
    { x: 1 / 0 },
  ])('refuses %j without throwing', (value) => {
    expect(found(value)).not.toEqual([]);
  });
});

describe('validateConfig', () => {
  const check = (config: JsonValue, name = 'restock') => {
    const { memory, problems } = validateConfig({
      kind: accepted(kindJson(name)),
      config,
    });
    const places = problems.map(({ code, at }) => {
      return { code, at };
    });
    return { memory, places };
  };

  test('answers the initial memory', () => {
    expect(check(RESTOCK_CONFIG)).toEqual({ memory: {}, places: [] });
    expect(check(FOUR_EYES_CONFIG, 'four-eyes')).toEqual({
      memory: { proposer: '', proposal: 0, approvers: [] },
      places: [],
    });
  });

  test.each([
    ['a missing field', { min: undefined }, 'bad_value', '/min'],
    ['a field nobody declared', { extra: 1 }, 'bad_value', '/extra'],
    ['a value of another type', { min: '5' }, 'bad_value', '/min'],
    ['an empty subject', { subject: '' }, 'bad_value', '/subject'],
    ['an invariant', { min: 10 }, 'invariant_violated', '/config_invariants/0'],
  ])('refuses %s', (_name, edit, code, at) => {
    const config = JSON.parse(JSON.stringify({ ...RESTOCK_CONFIG, ...edit }));
    expect(check(config)).toEqual({ memory: null, places: [{ code, at }] });
  });

  test.each([
    ['nobody', { reviewer: [] }, '/roles/reviewer'],
    ['a name alone', { reviewer: 'r' }, '/roles/reviewer'],
    [
      'an empty id',
      { reviewer: [{ type: 'user', id: '' }] },
      '/roles/reviewer/0',
    ],
    [
      'an empty type',
      { reviewer: [{ type: '', id: 'r' }] },
      '/roles/reviewer/0',
    ],
    ['no id', { reviewer: [{ type: 'user' }] }, '/roles/reviewer/0'],
    [
      'more than who it is',
      { reviewer: [{ type: 'user', id: 'r', kind: 'human' }] },
      '/roles/reviewer/0',
    ],
    ['a role nobody declared', { boss: bind('z') }, '/roles/boss'],
    ['an inherited name', { toString: bind('z') }, '/roles/toString'],
    ['a name with a slash', { 'a/b~c': bind('z') }, '/roles/a~1b~0c'],
  ])('refuses a role bound to %s', (_name, edit, at) => {
    const roles = { ...RESTOCK_CONFIG.roles, ...edit };
    expect(check({ ...RESTOCK_CONFIG, roles })).toEqual({
      memory: null,
      places: [{ code: 'bad_role', at }],
    });
  });

  test('refuses a deadline the config makes impossible', () => {
    const schema = '/config/properties/lead_time';
    const kind = accepted(
      change({ kind: 'restock', set: { [schema]: { type: 'number' } } })
    );
    for (const lead_time of [0, 1.5, 1e12]) {
      const config = { ...RESTOCK_CONFIG, lead_time };
      expect(validateConfig({ kind, config }).problems).toMatchObject([
        { code: 'bad_deadline', at: '/machine/states/ordered/timeout/after' },
      ]);
    }
  });

  test.each<JsonValue>([
    { '<': [{ var: 'config.subject' }, 1] },
    { var: 'config.min' },
  ])('an invariant that does not answer true is violated: %j', (invariant) => {
    const kind = accepted(
      change({ kind: 'restock', set: { '/config_invariants': [invariant] } })
    );
    expect(
      validateConfig({ kind, config: RESTOCK_CONFIG }).problems
    ).toMatchObject([{ code: 'invariant_violated' }]);
  });

  test('accepts exactly 64 KiB', () => {
    const sized = (length: number) => {
      return { ...RESTOCK_CONFIG, subject: 'a'.repeat(length) };
    };
    const room = 64 * 1024 - canonicalJson(sized(0)).length;
    expect(check(sized(room)).places).toEqual([]);
    expect(check(sized(room + 1)).places).toEqual([
      { code: 'too_large', at: '' },
    ]);
  });

  test('refuses a config over 64 KiB', () => {
    const config = { ...RESTOCK_CONFIG, subject: 'é'.repeat(33 * 1024) };
    expect(check(config).places).toEqual([{ code: 'too_large', at: '' }]);
  });

  test('names one mismatch, however many a value has', () => {
    const names = Array.from({ length: 256 }, (_, index) => {
      return `n${index}`;
    });
    const items = { type: 'array', items: { required: names } };
    const kind = accepted(
      change({ kind: 'restock', set: { '/config/properties/x': items } })
    );
    const x = Array.from({ length: 20_000 }, () => {
      return {};
    });
    const config = { ...RESTOCK_CONFIG, x };
    expect(validateConfig({ kind, config }).problems).toMatchObject([
      { code: 'bad_value', at: '/x/0/n0' },
    ]);
  });

  test('refuses an initial memory that cannot be written', () => {
    const kind = accepted(
      change({
        kind: 'restock',
        set: {
          '/config/properties/deep': {},
          '/memory/schema/properties/deep': {},
          '/memory/initial/deep': [[{ var: 'config.deep' }]],
        },
      })
    );
    let deep: JsonValue = 1;
    for (let level = 0; level < 62; level += 1) deep = [deep];
    const config = { ...RESTOCK_CONFIG, deep };
    expect(validateConfig({ kind, config }).problems).toMatchObject([
      { code: 'bad_memory', at: '/memory/initial' },
    ]);
  });

  test('refuses an initial memory outside its schema or its size', () => {
    const start = (edit: Record<string, JsonValue>) => {
      const kind = accepted(change({ kind: 'four-eyes', set: edit }));
      return validateConfig({ kind, config: FOUR_EYES_CONFIG }).problems;
    };
    expect(start({ '/memory/initial/proposal': -1 })).toMatchObject([
      { code: 'bad_memory', at: '/memory/initial/proposal' },
    ]);
    expect(
      start({ '/memory/initial/proposal': { '-': ['a', 1] } })
    ).toMatchObject([{ code: 'bad_memory', at: '/memory/initial/proposal' }]);
    const bytes = canonicalJson({ proposer: '', proposal: 0, approvers: [] });
    expect(start({ '/memory/max_bytes': bytes.length })).toEqual([]);
    expect(
      start({ '/memory/max_bytes': 8, '/memory/initial/proposal': -1 })
    ).toMatchObject([{ code: 'bad_memory', at: '/memory/max_bytes' }]);
    const accents = { '/memory/initial/proposer': 'é'.repeat(20) };
    expect(start({ ...accents, '/memory/max_bytes': 75 })).toMatchObject([
      { code: 'bad_memory', at: '/memory/max_bytes' },
    ]);
    expect(start({ '/memory/max_bytes': 8 })).toMatchObject([
      { code: 'bad_memory', at: '/memory/max_bytes' },
    ]);
  });

  test.each<JsonValue>([null, [], 'x', { subject: '\ud800' }])(
    'refuses %j without throwing',
    (config) => {
      expect(check(config).memory).toBeNull();
    }
  );

  test('does not take an inherited name for a value', () => {
    const kind = accepted(
      change({
        kind: 'restock',
        set: { '/config/required/7': 'constructor' },
      })
    );
    expect(
      validateConfig({ kind, config: RESTOCK_CONFIG }).problems
    ).toMatchObject([{ code: 'bad_value', at: '/constructor' }]);
  });
});

describe('authorize', () => {
  const ask = (
    type: string,
    principal: { type: string; id: string; kind: 'agent' | 'human' | 'service' }
  ) => {
    return authorize({
      kind: accepted(kindJson('four-eyes')),
      config: FOUR_EYES_CONFIG,
      type,
      principal,
    });
  };
  const person = (id: string) => {
    return { type: 'user', id, kind: 'human' as const };
  };

  test.each([
    ['propose', person('ana'), 'allowed'],
    ['approve', person('bia'), 'allowed'],
    ['close', person('p'), 'allowed'],
    ['propose', person('bia'), 'forbidden'],
    ['close', person('ana'), 'forbidden'],
    ['approve', person('p'), 'forbidden'],
    ['approve', person('nobody'), 'forbidden'],
    ['propose', { type: 'agent', id: 'ana', kind: 'human' }, 'forbidden'],
    ['propose', { type: 'user', id: 'ana', kind: 'agent' }, 'forbidden'],
    ['tick', person('ana'), 'forbidden'],
    ['tick', { type: 'service', id: 'm', kind: 'service' }, 'forbidden'],
    ['unknown', person('ana'), 'forbidden'],
    ['constructor', person('ana'), 'forbidden'],
  ] as const)('%s by %j is %s', (type, principal, answer) => {
    expect(ask(type, principal)).toBe(answer);
  });

  test('a binding that is not exactly a principal authorizes nobody', () => {
    const kind = accepted(kindJson('four-eyes'));
    const holders: JsonObject[] = [
      { type: 'user', id: 'ana', kind: 'human' },
      { type: 'user', id: '' },
    ];
    for (const holder of holders) {
      const roles = { proposer: [holder] };
      const principal = person(String(holder.id));
      expect(
        authorize({ kind, config: { roles }, type: 'propose', principal })
      ).toBe('forbidden');
    }
  });

  test.each([null, undefined, {}, { type: 'user', id: 'p' }, 'p'])(
    'the principal %j is nobody',
    (principal) => {
      const kind = accepted(kindJson('four-eyes'));
      const request = { kind, config: FOUR_EYES_CONFIG, type: 'close' };
      expect(authorize({ ...request, principal } as never)).toBe('forbidden');
    }
  );

  test.each(['agent', 'human', 'service'] as const)(
    'a role that names no kind of principal takes the %s',
    (kind) => {
      const principal = { type: 'user', id: 'p', kind };
      expect(ask('close', principal)).toBe('allowed');
    }
  );

  test('a config with no roles authorizes nobody', () => {
    const kind = accepted(kindJson('four-eyes'));
    const principal = person('ana');
    expect(authorize({ kind, config: {}, type: 'propose', principal })).toBe(
      'forbidden'
    );
  });
});
