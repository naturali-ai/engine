import fs from 'node:fs';
import path from 'node:path';

import {
  authorize,
  canonicalJson,
  type JsonObject,
  type JsonValue,
  overlappingRoles,
  validateConfig,
  validateKind,
} from 'src/index';

import { composedAdmission } from '../explorer/admission';
import {
  accepted,
  bind,
  change,
  FOUR_EYES_CONFIG,
  kindJson,
  readJson,
  RESTOCK_CONFIG,
} from '../fixtures/kinds';

type Refusal = {
  name: string;
  kind: string;
  set?: Record<string, JsonValue>;
  remove?: string[];
  problem: { code: string; at: string };
};

const refusals: Refusal[] = readJson('kind-refusals.json');

const found = (kind: JsonValue) => {
  return validateKind(kind).problems.map(({ code, at }) => {
    return { code, at };
  });
};

const FOUR_EYES_STATES = Object.keys(
  accepted(kindJson('four-eyes')).machine.states
);

/** Here `REVIEW` answers a question, and the next question ends its call. */
const ASKED = ['composed-admission', 'timed-ticket'];

const PUBLISHED = fs
  .readdirSync(path.join(__dirname, '../../../conformance/kinds'))
  .map((file) => {
    return path.basename(file, '.json');
  });

describe('the published kinds', () => {
  // What answers in a review, or calls again, ends the call to a person or
  // starts it over, and what does not call leads there without one.
  test.each(PUBLISHED)('%s calls a person until the review ends', (name) => {
    const { machine, statuses } = accepted(kindJson(name));
    const outcomes = Object.entries(machine.states).flatMap(
      ([from, { on, confirm, timeout }]) => {
        const handlers = Object.values({ ...machine.default, ...on });
        const others = [
          ...(confirm ?? []),
          ...handlers.flatMap(({ on_missing, rows }) => {
            return on_missing ? [on_missing, ...rows] : rows;
          }),
        ];
        return [...(timeout ? [timeout] : []), ...others].map((outcome) => {
          const { status, reason, to = from } = outcome;
          const isDeadline = outcome === timeout;
          return { from, to, meaning: statuses[status], reason, isDeadline };
        });
      }
    );
    const reviews = outcomes.flatMap(({ meaning, to, isDeadline }) => {
      const isAnswer = ASKED.includes(name) && to === machine.initial;
      return !isAnswer && (meaning === 'calls' || isDeadline) ? [to] : [];
    });
    const uncalled = outcomes.filter(({ from, to, meaning }) => {
      return (
        reviews.includes(to) && meaning !== (from === to ? 'waits' : 'calls')
      );
    });
    expect(uncalled).toEqual([]);
  });

  test.each(PUBLISHED)('%s takes late what it takes in time', (name) => {
    const { states } = accepted(kindJson(name)).machine;
    const lost = Object.values(states).flatMap(({ confirm, timeout }) => {
      const late = states[timeout?.to ?? '']?.confirm;
      const isOpen = states[timeout?.to ?? '']?.on?.settle;
      if (!isOpen) return [];
      return (confirm ?? []).filter((row) => {
        return !late?.some(({ when, ...other }) => {
          return (
            canonicalJson({ ...other, when: row.when }) ===
              canonicalJson(row) &&
            canonicalJson(when).includes(canonicalJson(row.when))
          );
        });
      });
    });
    expect(lost).toEqual([]);
  });

  // One that nothing reads is a time or a limit whose place another took.
  test.each(PUBLISHED)('%s reads all of its config', (name) => {
    const { config, ...rules } = accepted(kindJson(name));
    const text = JSON.stringify(rules);
    const unread = Object.keys(Object(config.properties)).filter((key) => {
      return !text.includes(`{"var":"config.${key}"}`);
    });
    expect(unread).toEqual(['roles']);
  });
});

describe('validateKind', () => {
  test.each(refusals)('refuses $name', ({ problem, ...edit }) => {
    const { kind, problems } = validateKind(change(edit));
    expect(kind).toBeNull();
    const message = expect.stringMatching(/\w/);
    expect(problems).toContainEqual({ ...problem, message });
    if (problem.code === 'bad_format') expect(problems).toHaveLength(1);
  });

  test.each<[string, JsonValue, string]>([
    ['/config/properties/min/type', 'text', 'must be equal to one of'],
    ['/config/properties/min/type', 5, 'must be string'],
    ['/config/properties/min/type/1', ['null', 'x'], 'must be equal to one of'],
    ['/config/required', ['roles'], '{"const":"subject"}'],
    ['/config/required', [], '{"const":"subject"}'],
    ['/config/required', ['subject'], '{"const":"roles"}'],
    ['/inputs/0/pick', 'first', '["all","latest"]'],
    ['/roles/buyer/events', ['resolve'], 'must not be here'],
    ['/roles/a b', { class: 'executor' }, 'property name must be valid'],
  ])('one mistake, at %s with %j, is one problem', (at, value, message) => {
    const place = at.replace(/\/\d+$/, '');
    const kind = change({ kind: 'restock', set: { [place]: value } });
    expect(validateKind(kind).problems).toEqual([
      { code: 'bad_format', at, message: expect.stringContaining(message) },
    ]);
  });

  test.each(PUBLISHED)('%s holds with its statuses renamed', (name) => {
    const text = JSON.stringify(kindJson(name));
    const renamed = text.replaceAll('"WAIT"', '"HOLD"');
    accepted(JSON.parse(renamed.replaceAll('"REVIEW"', '"CALL"')));
  });

  test('a clock that waits forever is one under any name', () => {
    const text = JSON.stringify(
      change({
        kind: 'restock',
        remove: ['/machine/states/blind/timeout'],
      })
    );
    const problems = found(JSON.parse(text));
    expect(problems).toContainEqual({
      code: 'no_exit',
      at: '/machine/states/blind',
    });
    const renamed = JSON.parse(text.replaceAll('"WAIT"', '"HOLD"'));
    expect(found(renamed)).toEqual(problems);
  });

  const TIME_READ = '/machine/states/normal/on/tick/rows/0/when';
  const SETTLE = '/machine/states/review_overdue/on/settle/rows/0/settle';

  test.each<[string, Partial<Refusal>, Refusal['problem']]>([
    [
      'two clocks, though nothing waits',
      {
        set: {
          '/events': { tick: { class: 'clock' }, tock: { class: 'clock' } },
          '/inputs': [],
          '/machine/states': { normal: { on: {} } },
        },
      },
      { code: 'bad_clock', at: '/events' },
    ],
    [
      'a clock that takes the time itself for an answer',
      { set: { [TIME_READ]: { var: 'now' } } },
      { code: 'bad_now', at: TIME_READ },
    ],
    [
      'a settle that says nothing',
      { remove: ['/events/settle/input'] },
      { code: 'bad_settle', at: SETTLE },
    ],
    [
      'a settle that may say nothing',
      { remove: ['/events/settle/input/required'] },
      { code: 'bad_settle', at: SETTLE },
    ],
  ])('refuses %s', (_, edit, problem) => {
    const kind = change({ kind: 'restock', ...edit });
    expect(found(kind)).toContainEqual(problem);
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
      remove: [
        ...settle,
        '/machine/states/expired/on/settle',
        '/machine/states/review/on/settle',
      ],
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

  test('with no default, every state handles every event', () => {
    const kind = change({ kind: 'restock', remove: ['/machine/default'] });
    expect(found(kind)).toContainEqual({
      code: 'handler_missing',
      at: '/machine/states/normal/on/settle',
    });
  });

  test('a clock handler that says nothing of its evidence is no handler', () => {
    const at = '/machine/states/normal/on/tick';
    const kind = change({
      kind: 'restock',
      remove: [`${at}/needs`, `${at}/on_missing`],
    });
    expect(found(kind)).toEqual([{ code: 'needs_missing', at }]);
  });

  test('a revision that reads no path is refused, and never thrown', () => {
    const at = '/inputs/0/observation/revision';
    const kind = change({ kind: 'restock', set: { [at]: { var: 1 } } });
    expect(found(kind)).toEqual([{ code: 'bad_path', at }]);
  });

  test('a kind with no inputs names no needs', () => {
    const states = '/machine/states';
    accepted(
      change({
        kind: 'four-eyes',
        set: { '/inputs': [] },
        remove: [
          `${states}/executing/confirm`,
          `${states}/review/confirm`,
          `${states}/executing/on/tick/on_missing`,
          ...FOUR_EYES_STATES.map((state) => {
            return `${states}/${state}/on/tick/needs`;
          }),
        ],
      })
    );
  });

  test.each<JsonValue>([1, 10 ** 9, { var: 'config.min' }])(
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

  test('an actor reads the time as it likes', () => {
    const rows = '/machine/states/review_overdue/on/settle/rows/0';
    const at = { time_add: [{ var: 'now' }, 60] };
    accepted(
      change({
        kind: 'restock',
        set: {
          '/memory/schema/properties/at': {},
          '/memory/initial/at': '',
          [`${rows}/set`]: { at },
        },
      })
    );
  });

  test.each<JsonValue>([
    { var: 'now' },
    { '>=': [{ var: 'now' }, { var: 'memory.entered_at' }] },
  ])('a clock keeps %j', (expression) => {
    accepted(
      change({
        kind: 'restock',
        set: {
          '/memory/schema/properties/at': {},
          '/memory/initial/at': '',
          '/machine/states/normal/on/tick/rows/1/set': { at: expression },
        },
      })
    );
  });

  test('two states whose evidence answers', () => {
    const state = (to: string) => {
      const row = { id: 'c', when: { '==': [1, 1] }, status: 'OK' };
      return {
        confirm: [{ ...row, reason: 'in_review', to }],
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
    const state = { on: {}, confirm: rows };
    const kind = change({ kind: 'restock' });
    const states = { ['/'.repeat(30_000)]: state };
    const machine = { initial: 'a', states };
    expect(validateKind({ ...kind, machine }).problems).toHaveLength(1);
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

  test('a wait that a person leads to where a deadline calls', () => {
    const row = { id: 'o', when: true, status: 'WAIT', reason: 'in_review' };
    const state = (to: string) => {
      return {
        on: {
          tick: { needs: [], rows: [row] },
          resolve: { rows: [{ ...row, to }] },
        },
      };
    };
    const states = '/machine/states';
    const set = {
      [`${states}/pa`]: state('pb'),
      [`${states}/pb`]: state('blind'),
    };
    accepted(change({ kind: 'restock', set }));
  });

  test('a deadline that an agent goes on renewing', () => {
    const row = { id: 'o', when: true, status: 'WAIT', reason: 'in_review' };
    const state = (to: string) => {
      const on = {
        tick: { needs: [], rows: [row] },
        ping: { rows: [{ ...row, to }] },
      };
      const call = { status: 'REVIEW', reason: 'sensor_silent' };
      return { timeout: { ...call, after: 60, to: 'review_silent' }, on };
    };
    accepted(
      change({
        kind: 'restock',
        set: {
          '/events/ping': { class: 'actor' },
          '/roles/bot': {
            class: 'actor',
            events: ['ping'],
            principal_kind: ['agent'],
          },
          '/machine/default/ping': { rows: [row] },
          '/machine/states/pa': state('pb'),
          '/machine/states/pb': state('pa'),
        },
      })
    );
  });

  test('refuses a handler that costs too much', () => {
    const row = (index: number): JsonObject => {
      return {
        id: `row-${index}`,
        when: {
          '==': [
            { len: [{ filter: [[], { '==': [{ var: 'item.a' }, 1] }] }] },
            0,
          ],
        },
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

  test('lets an open schema require, and a rule read, what it does not declare', () => {
    const listed = { type: 'object', required: ['elsewhere'] };
    accepted(
      change({
        kind: 'restock',
        set: {
          '/memory/schema/properties/listed': listed,
          '/machine/states/normal/on/tick/rows/0/when': {
            is_null: [{ var: 'memory.listed.elsewhere' }],
          },
        },
      })
    );
  });

  test('takes a schema of 512 schemas, names and values, and no more', () => {
    const listing = (length: number) => {
      const values = Array.from({ length: 250 }, () => {
        return 1;
      });
      const properties = { a: { enum: values }, b: { enum: values } };
      const rest = { enum: values.slice(0, length) };
      const schema = { type: 'object', properties: { ...properties, rest } };
      return change({
        kind: 'restock',
        set: { '/events/settle/input': schema },
      });
    };
    // Four schemas, and the values they list.
    const at = '/events/settle/input';
    expect(found(listing(8))).not.toContainEqual({ code: 'too_costly', at });
    expect(found(listing(9))).toContainEqual({ code: 'too_costly', at });
  });

  test('counts the names and the values a schema lists', () => {
    const names = Array.from({ length: 200 }, (_, index) => {
      return `n${index}`;
    });
    for (const keyword of ['required', 'enum']) {
      const properties = Object.fromEntries(
        names.slice(0, 6).map((name) => {
          return [name, { [keyword]: names }];
        })
      );
      const kind = change({
        kind: 'restock',
        set: { '/memory/schema/properties/listed': { properties } },
      });
      expect(found(kind)).toEqual([
        { code: 'too_costly', at: '/memory/schema' },
      ]);
    }
  });

  test('counts what it reads again of seconds inside seconds', () => {
    let seconds: JsonValue = [
      ...Array.from({ length: 6000 }, () => {
        return 1;
      }),
      { var: 'memory.entered_at' },
    ];
    for (let depth = 0; depth < 12; depth += 1) {
      seconds = { time_add: ['x', seconds] };
    }
    const kind = change({
      kind: 'restock',
      set: {
        '/machine/states/normal/on/tick/rows/0/when': { is_null: [seconds] },
      },
    });
    expect(found(kind)).toEqual([{ code: 'too_costly', at: '/config' }]);
  });

  test('reads the evidence of a handler once for each state, not for each row', () => {
    const kind = change({
      kind: 'four-eyes',
      remove: FOUR_EYES_STATES.map((state) => {
        return `/machine/states/${state}/on/propose`;
      }),
    });
    const row = { when: true, status: 'OK', reason: 'idle' };
    const rows: JsonObject[] = Array.from({ length: 128 }, (_, index) => {
      return { ...row, id: `r${index}`, when: index === 127 };
    });
    let reads = 0;
    Object.defineProperty(rows[0], 'when', {
      enumerable: true,
      get: () => {
        reads += 1;
        return false;
      },
    });
    const machine = kind.machine as { states: JsonObject; default: JsonObject };
    machine.default.propose = { rows };
    for (const event of ['approve', 'tick']) {
      machine.default[event] = { needs: [], rows: [{ ...row, id: 'r' }] };
    }
    for (let index = FOUR_EYES_STATES.length; index < 64; index += 1) {
      machine.states[`s${index}`] = { on: {} };
    }
    accepted(kind);
    expect(reads).toBeLessThan(2 * 64);
  });

  test('names the first problem of an expression, and no other', () => {
    const kind = change({
      kind: 'restock',
      set: { '/config_invariants': [[{}, { '<': [1] }], { some: [] }] },
    });
    expect(found(kind)).toEqual([
      { code: 'unknown_operator', at: '/config_invariants/0/0' },
      { code: 'unknown_operator', at: '/config_invariants/1' },
    ]);
  });

  test.each<[string, Record<string, JsonValue>]>([
    [
      'names nobody declared',
      {
        '/memory/initial': Object.fromEntries(
          Array.from({ length: 256 }, (_, index) => {
            return [`n${index}`, 0];
          })
        ),
      },
    ],
    [
      'handlers that are missing',
      {
        '/events': Object.fromEntries(
          Array.from({ length: 64 }, (_, index) => {
            return [`e${index}`, { class: 'actor' }];
          })
        ),
      },
    ],
    [
      'expressions that are refused',
      { '/config_invariants': Array(128).fill({}) },
    ],
    [
      'times a clock cannot wait for',
      {
        '/machine/states/normal/on/tick/rows': Array.from(
          { length: 128 },
          (_, index) => {
            const isLast = index === 127;
            return {
              id: `r${index}`,
              when: isLast || { is_null: [{ var: 'now' }] },
              status: 'OK',
              reason: 'level_ok',
            };
          }
        ),
      },
    ],
    [
      'times moved too far',
      {
        '/config_invariants': Array.from({ length: 128 }, () => {
          return { is_null: [{ time_add: ['x', 1e12] }] };
        }),
      },
    ],
  ])('answers at most 100 problems: %s', (_name, set) => {
    const { problems } = validateKind(change({ kind: 'restock', set }));
    expect(problems).toHaveLength(100);
  });

  test('measures a kind in bytes, before it reads it', () => {
    const kind = change({
      kind: 'restock',
      set: { '/reasons/settled': 'é'.repeat(130 * 1024) },
    });
    expect(found(kind)).toEqual([{ code: 'too_large', at: '' }]);
  });

  test('accepts exactly 256 KiB', () => {
    const sized = (length: number) => {
      const reasons = Array.from({ length: 256 }, (_, index) => {
        const more = Math.max(0, Math.min(1023, length - index * 1023));
        return [`/reasons/r${index}`, 'a'.repeat(1 + more)];
      });
      return change({ kind: 'restock', set: Object.fromEntries(reasons) });
    };
    const room = 256 * 1024 - canonicalJson(sized(0)).length;
    accepted(sized(room));
    expect(found(sized(room + 1))).toEqual([{ code: 'too_large', at: '' }]);
  });

  test('reads a kind with inputs as one that needs a clock', () => {
    const kind = change({
      kind: 'restock',
      set: { '/events/tick': { class: 'actor' } },
      remove: ['blind', 'ordered', 'review_overdue', 'review_silent'].flatMap(
        (name) => {
          const state = `/machine/states/${name}`;
          return [`${state}/timeout`, `${state}/confirm`];
        }
      ),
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
    ['a malformed text', { subject: '\ud800' }, 'not_canonical', ''],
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

  const TICKET_CONFIG = {
    subject: 'door:1',
    roles: {
      requester: bind('a'),
      sensor: bind('m', 'service'),
      provisioner: bind('p'),
    },
  };

  const OF: Record<string, { subject: string; roles: JsonObject }> = {
    restock: RESTOCK_CONFIG,
    'timed-ticket': TICKET_CONFIG,
    'composed-admission': composedAdmission().config,
  };

  test.each<[string, string, JsonObject, string[]]>([
    [
      'who observes and acts',
      'restock',
      { buyer: bind('m', 'service') },
      ['meter', 'buyer'],
    ],
    [
      'who observes and sends events',
      'restock',
      { reviewer: bind('m', 'service') },
      ['meter', 'reviewer'],
    ],
    [
      'who arranges and acts',
      'restock',
      { provisioner: bind('b', 'agent') },
      ['buyer', 'provisioner'],
    ],
    [
      'who arranges, and observes beside another',
      'restock',
      { provisioner: [...bind('p'), ...bind('m', 'service')] },
      ['meter', 'provisioner'],
    ],
    [
      'who arranges and may propose unattended',
      'composed-admission',
      { requester: bind('p') },
      ['requester', 'provisioner'],
    ],
    ['who arranges and reviews', 'restock', { reviewer: bind('p') }, []],
    [
      'two of one id and another type',
      'restock',
      { buyer: bind('m', 'agent') },
      [],
    ],
    [
      'who observes and asks, where nothing is done',
      'timed-ticket',
      { requester: bind('m', 'service') },
      [],
    ],
  ])('gives apart the roles of %s', (_name, name, edit, overlapping) => {
    const { roles, ...config } = OF[name];
    const kind = accepted(kindJson(name));
    const bound = { ...config, roles: { ...roles, ...edit } };
    const problems = overlapping.map((role) => {
      return expect.objectContaining({
        code: 'bad_role',
        at: `/roles/${role}`,
      });
    });
    expect(validateConfig({ kind, config: bound }).problems).toEqual(problems);
  });

  test('compares every identity a host finds behind a role', () => {
    const kind = accepted(kindJson('restock'));
    const holders = [
      { role: 'meter', identities: ['key:1', 'user:ana'] },
      { role: 'buyer', identities: ['key:2', 'user:ana'] },
      { role: 'provisioner', identities: ['user:bia'] },
    ];
    expect(overlappingRoles({ kind, holders })).toEqual(['meter', 'buyer']);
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

  const TIME = '2026-01-01T00:00:00.000Z';
  const OVER = { time_add: [TIME, { '+': [{ var: 'config.min' }, 1e9] }] };
  const IS_OVER = { '<': [OVER, TIME] };

  test.each<[string, JsonValue, string]>([
    ['in an action', OVER, ''],
    ['in a list', [[OVER]], '/0/0'],
    ['for each item', { filter: [[], IS_OVER] }, '/filter/1/</0'],
    ['in the time of another', { time_add: [OVER, 1] }, '/time_add/0'],
    [
      'in the seconds of another',
      { time_add: [TIME, { if: [IS_OVER, 1, 2] }] },
      '/time_add/1/if/0/</0',
    ],
    [
      'over what can be written',
      {
        time_add: [
          TIME,
          { '+': [{ var: 'config.min' }, Number.MAX_VALUE, Number.MAX_VALUE] },
        ],
      },
      '',
    ],
  ])('finds the seconds of a time_add %s', (_name, expression, inside) => {
    const at = '/machine/states/normal/on/tick/rows/0/action/due';
    const kind = accepted(
      change({ kind: 'restock', set: { [at]: expression } })
    );
    expect(
      validateConfig({ kind, config: RESTOCK_CONFIG }).problems
    ).toMatchObject([
      { code: 'bad_deadline', at: `${at}${inside}/time_add/1` },
    ]);
  });

  test('refuses to move a time by more than the limit, as the config is known', () => {
    const grace = { var: 'config.grace' };
    const when: JsonValue = {
      and: [
        { '!': [{ is_null: [grace] }] },
        {
          '>=': [
            { var: 'now' },
            { time_add: [{ var: 'memory.entered_at' }, grace] },
          ],
        },
      ],
    };
    const at = '/machine/states/normal/on/tick/rows/0/when';
    const kind = accepted(
      change({
        kind: 'restock',
        set: { '/config/properties/grace': {}, [at]: when },
      })
    );
    const placesOf = (edit: JsonObject) => {
      const config = { ...RESTOCK_CONFIG, ...edit };
      return validateConfig({ kind, config }).problems.map((problem) => {
        return `${problem.code} ${problem.at}`;
      });
    };
    for (const grace of [1e9, -1e9, 0, null]) {
      expect(placesOf({ grace })).toEqual([]);
    }
    expect(placesOf({})).toEqual([]);
    for (const grace of [1e9 + 1, -1e9 - 1, 1e12, 1.5, '60', true, [1]]) {
      expect(placesOf({ grace })).toEqual([
        `bad_deadline ${at}/and/1/>=/1/time_add/1`,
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
    ).toMatchObject([
      { code: 'invariant_violated', message: expect.stringMatching(/\w/) },
    ]);
  });

  test('accepts exactly 64 KiB, counted in bytes', () => {
    const sized = (length: number) => {
      return { ...RESTOCK_CONFIG, subject: `é${'a'.repeat(length)}` };
    };
    const room = 64 * 1024 - Buffer.byteLength(canonicalJson(sized(0)));
    expect(check(sized(room)).places).toEqual([]);
    expect(check(sized(room + 1)).places).toEqual([
      { code: 'too_large', at: '' },
    ]);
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

  test.each<JsonValue>([
    null,
    [],
    'x',
    { subject: '\ud800' },
    { subject: '\u0000' },
  ])('refuses %j without throwing', (config) => {
    expect(check(config).memory).toBeNull();
  });

  test('does not take an inherited name for a value', () => {
    const kind = accepted(
      change({
        kind: 'restock',
        set: {
          '/config/required/7': 'constructor',
          '/config/properties/constructor': {},
        },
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
