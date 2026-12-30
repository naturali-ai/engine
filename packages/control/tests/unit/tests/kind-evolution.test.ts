import { type JsonObject, validateConfig } from 'src/index';

import { evolutionLine } from '../explorer/evolution';
import { describeKind } from '../explorer/holds';
import { type Edit, withRow } from '../explorer/samples';
import {
  at,
  decided,
  inState,
  reading,
  run,
  sent,
  start,
} from '../fixtures/supervision';

const judging = (id: string, change?: Edit['set']): Edit => {
  const at = 'judging/on/tick/rows';
  return withRow({ kind: 'evolution-line', at, id, change });
};

const worldOf = (...revisions: string[]) => {
  return (edit?: Edit) => {
    return evolutionLine(revisions, edit);
  };
};

const { rows } = evolutionLine([]).kind.machine.states.judging.on.tick;

/** The condition of the row, with one text in the place of another. */
const conditionOf = (id: string, from: string, to: string) => {
  const row = rows.find((other) => {
    return other.id === id;
  });
  return JSON.parse(JSON.stringify(row?.when).replace(from, to));
};

const FAILED = '{"var":"inputs.report.value.failed"}';

const OWED =
  '{"set_union":[{"var":"config.checks"},{"var":"memory.obligations"}]}';

const PERIOD = '{"var":"config.reduce_every"}';

/** The end of the condition: as many changes as the config says. */
const EVERY = `,${PERIOD}]}]}`;

const IMPORTS = { var: 'inputs.imports.value.forbidden' };

describe('a line of changes evolves', () => {
  describeKind({
    kind: evolutionLine([]).kind,
    worlds: {
      'one after another': worldOf('plain', 'again'),
      'a check it owes': worldOf('fails', 'silent'),
      'a check nobody asks for': worldOf('spoils'),
      'a new import': worldOf('reduces', 'imports'),
      'an import that comes back': worldOf('reduces', 'plain'),
      'a debt that stays, once reduced': worldOf('reduces', 'keeps'),
      'one from outside': worldOf('plain', 'outside'),
      'all the debt gone': worldOf('clean', 'bare'),
      'no debt to reduce': (edit) => {
        return evolutionLine(['plain'], edit, 0);
      },
    },
    spare: ['nothing_to_settle'],
    people: ['resolve', 'retire', 'settle'],
    isPublished: true,
    defects: [
      [
        'a rejected change becomes the baseline, and enters when sent again',
        'a new import',
        judging('repair', {
          set: {
            debt: IMPORTS,
            attempts: { '+': [{ var: 'memory.attempts' }, 1] },
          },
        }),
        'a forbidden import enters',
      ],
      [
        'the debt that fell may grow back',
        'an import that comes back',
        {
          set: {
            '/machine/states/integrated/on/tick/rows/0/set/debt': {
              var: 'config.debt',
            },
          },
        },
        'a forbidden import enters',
      ],
      [
        'what a rejected change taught is forgotten',
        'a check it owes',
        judging('taught'),
        'a change enters without a check it owes',
      ],
      [
        'what a replaced change taught is forgotten',
        'a check it owes',
        withRow({
          kind: 'evolution-line',
          at: 'judging/on/check/rows',
          id: 'taught',
        }),
        'a change enters without a check it owes',
      ],
      [
        'a check with no result passes',
        'a check it owes',
        judging('inconclusive'),
        'a change enters without a check it owes',
      ],
      [
        'a failure in a check nobody asks for passes',
        'a check nobody asks for',
        judging('repair', {
          when: conditionOf(
            'repair',
            FAILED,
            `{"set_intersection":[${OWED},${FAILED}]}`
          ),
        }),
        'a change enters with a failed check',
      ],
      [
        'the debt may wait for ever',
        'one after another',
        judging('reduce'),
        'the debt is not reduced in time',
      ],
      [
        'the debt that is left may wait for ever',
        'a debt that stays, once reduced',
        judging('reduce', {
          when: conditionOf('reduce', '"memory.debt"', '"config.debt"'),
        }),
        'the debt is not reduced in time',
      ],
      [
        'the first revision asked for enters',
        'one after another',
        withRow({
          kind: 'evolution-line',
          at: 'judging/on/check/rows',
          id: 'replaced',
          change: { set: { since: { var: 'memory.since' } } },
        }),
        'takes in what nobody asks for',
      ],
      [
        'a report seen too late teaches nothing',
        'a check it owes',
        withRow({
          kind: 'evolution-line',
          at: 'late/on/tick/rows',
          id: 'taught',
        }),
        'a change enters without a check it owes',
      ],
      [
        'a person who resolves too soon drops what a report teaches',
        'a check it owes',
        {
          set: {
            '/machine/states/late/on/resolve': {
              rows: [
                {
                  id: 'resolved',
                  when: true,
                  status: 'OK',
                  reason: 'resolved',
                  to: 'idle',
                  set: { attempts: 0 },
                },
              ],
            },
          },
        },
        'a change enters without a check it owes',
      ],
      [
        'a person retires every check between changes',
        'a check it owes',
        withRow({
          kind: 'evolution-line',
          at: 'idle/on/retire/rows',
          id: 'retired',
          change: { set: { obligations: [] } },
        }),
        'a change enters without a check it owes',
      ],
      [
        'a person retires every check in a review',
        'a check it owes',
        withRow({
          kind: 'evolution-line',
          at: 'review/on/retire/rows',
          id: 'retired',
          change: { set: { obligations: [], attempts: 0 } },
        }),
        'a change enters without a check it owes',
      ],
      [
        'a retirement sent too soon forgets every check',
        'a check it owes',
        {
          set: {
            '/machine/default/retire/rows/0/set': { obligations: [] },
          },
        },
        'a change enters without a check it owes',
      ],
      [
        'what is made due replaces what was',
        'a check it owes',
        judging('taught', {
          set: { obligations: { var: 'inputs.report.value.promote' } },
        }),
        'a change enters without a check it owes',
      ],
      [
        'the debt must fall with every change',
        'one after another',
        judging('reduce', {
          when: conditionOf('reduce', EVERY, EVERY.replace(PERIOD, '1')),
        }),
        'asks for less debt before it is due',
      ],
      [
        'what is there already is integrated again',
        'no debt to reduce',
        judging('already'),
        'takes in what never landed',
      ],
      [
        'one attempt too many',
        'a new import',
        withRow({
          kind: 'evolution-line',
          at: 'returned/on/tick/rows',
          id: 'exhausted',
        }),
        'an attempt too many',
      ],
      [
        'what a person adopts is not kept',
        'one from outside',
        withRow({
          kind: 'evolution-line',
          at: 'review/on/resolve/rows',
          id: 'adopted',
          change: { set: { attempts: 0 } },
        }),
        'adopts another revision',
      ],
      [
        'whatever lands is this change',
        'one from outside',
        withRow({
          kind: 'evolution-line',
          at: 'integrating/confirm',
          id: 'integrated',
          change: {
            when: { '==': [{ var: 'inputs.landed.status' }, 'ok'] },
          },
        }),
        'takes in what never landed',
      ],
    ],
  });

  test.each([
    ['REPAIR', 'repair', { passed: ['test'], failed: ['owed'] }],
    ['REPAIR', 'repair', { passed: ['owed'], failed: ['test'] }],
    ['REPAIR', 'repair', { passed: ['owed', 'test'], failed: ['extra'] }],
    ['REVIEW', 'inconclusive', { passed: ['test'], failed: [] }],
    ['REVIEW', 'inconclusive', { passed: ['owed'], failed: [] }],
    ['REVIEW', 'inconclusive', { passed: ['owed'], failed: ['extra'] }],
    ['READY', 'authorized', { passed: ['owed', 'test'], failed: [] }],
  ])('answers %s, %s to a report of %j', (status, reason, report) => {
    const { kind, config } = evolutionLine([]);
    const supervision = inState(start({ kind, config }), 'judging', {
      candidate: 'new',
      obligations: ['owed'],
    });
    const told = (name: string, revision: string | null, value: JsonObject) => {
      return reading({
        recorded_at: at(0),
        stream_id: name,
        subject: 'repo:1',
        name,
        revision,
        value,
      });
    };
    const readings = [
      told('ci.report', 'new', { ...report, promote: [] }),
      told('arch.imports', 'new', { forbidden: ['a'] }),
      told('git.ref', null, { revision: 'main' }),
    ];
    const result = run({ kind, supervision, readings, now: at(0) });
    expect(decided(result)).toMatchObject({ status, reason });
  });

  test('a change that revokes a guarantee enters once a person retires it', () => {
    const { kind, config } = evolutionLine([]);
    const report = (name: string, value: JsonObject) => {
      const revision = name === 'git.ref' ? null : 'new';
      const told = { recorded_at: at(0), stream_id: name, subject: 'repo:1' };
      return reading({ ...told, name, revision, value });
    };
    const readings = [
      report('ci.report', { passed: ['test'], failed: [], promote: [] }),
      report('arch.imports', { forbidden: ['a'] }),
      report('git.ref', { revision: 'main' }),
    ];
    const known = { candidate: 'new', obligations: ['owed'] };
    const judging = inState(start({ kind, config }), 'judging', known);
    const called = run({ kind, supervision: judging, readings, now: at(0) });
    expect(decided(called)).toMatchObject({ reason: 'inconclusive' });
    const retire = (by: string) => {
      const event = sent('retire', { checks: ['owed'], note: 'n' }, by);
      const { supervision } = called;
      return run({ kind, supervision, event, now: at(1) });
    };
    expect(() => {
      return retire('a');
    }).toThrow('the sender has no role for it');
    const { supervision } = retire('r');
    expect(supervision.memory).toMatchObject({
      state: 'idle',
      obligations: [],
    });
  });

  test('a person retires, between changes, only the checks they name', () => {
    const { kind, config } = evolutionLine([]);
    const supervision = inState(start({ kind, config }), 'idle', {
      obligations: ['owed', 'other'],
    });
    const event = sent('retire', { checks: ['owed'], note: 'n' }, 'r');
    const result = run({ kind, supervision, event, now: at(0) });
    expect(result.supervision.memory).toMatchObject({
      state: 'idle',
      obligations: ['other'],
    });
  });

  test('a report seen too late teaches, and the person reads why they are called', () => {
    const { kind, config } = evolutionLine([]);
    const supervision = inState(start({ kind, config }), 'late', {
      candidate: 'new',
    });
    const report = reading({
      recorded_at: at(0),
      subject: 'repo:1',
      name: 'ci.report',
      revision: 'new',
      value: { passed: [], failed: [], promote: ['owed'] },
    });
    const result = run({ kind, supervision, readings: [report], now: at(0) });
    expect(decided(result)).toEqual({
      status: 'REVIEW',
      reason: 'no_evidence',
      state_to: 'review',
      rule_id: 'taught',
    });
    expect(result.supervision.memory.obligations).toEqual(['owed']);
  });

  test('a report that promotes more checks than fit calls a person, who keeps what is owed', () => {
    const { kind, config } = evolutionLine([]);
    const promote = Array.from({ length: 65 }, (_, index) => {
      return `check-${index}`;
    });
    const report = reading({
      recorded_at: at(0),
      subject: 'repo:1',
      name: 'ci.report',
      revision: 'new',
      value: { passed: [], failed: [], promote },
    });
    const called = run({
      kind,
      supervision: inState(start({ kind, config }), 'late', {
        candidate: 'new',
        obligations: ['owed'],
      }),
      readings: [report],
      now: at(0),
    });
    expect(decided(called)).toMatchObject({ state_to: 'review' });
    const { memory } = run({
      kind,
      supervision: called.supervision,
      event: sent('resolve', { adopt: '', note: '' }, 'r'),
      now: at(1),
    }).supervision;
    expect(memory).toMatchObject({ state: 'idle', obligations: ['owed'] });
  });

  test.each([
    ['not a list of names', { passed: [], failed: [], promote: 'lint' }],
    ['not an object', 5],
  ])(
    'a report that is %s, seen too late, calls a person in a day',
    (_, value) => {
      const { kind, config } = evolutionLine([]);
      const report = reading({
        recorded_at: at(0),
        subject: 'repo:1',
        name: 'ci.report',
        revision: 'new',
        value,
      });
      const supervision = inState(start({ kind, config }), 'late', {
        candidate: 'new',
      });
      const stuck = run({
        kind,
        supervision,
        readings: [report],
        now: at(0),
      });
      const called = run({
        kind,
        supervision: stuck.supervision,
        readings: [report],
        now: at(86_401),
      });
      expect(called.supervision.memory.state).toEqual('review');
    }
  );

  test('a check revision longer than the memory holds is refused at the event', () => {
    const { kind, config } = evolutionLine([]);
    const supervision = start({ kind, config });
    const refused = run({
      kind,
      supervision,
      event: sent('check', { revision: 'a'.repeat(257) }, 'a'),
      now: at(0),
    });
    expect(decided(refused)).toMatchObject({
      status: 'CONTROL_INVALID',
      reason: 'memory_invalid',
    });
    expect(refused.supervision.memory).toEqual(supervision.memory);
  });

  test.each(['debt', 'checks'])(
    'refuses a config whose %s has a name no memory holds',
    (field) => {
      const { kind, config } = evolutionLine([]);
      const named = (length: number) => {
        const given = { ...config, [field]: ['a'.repeat(length)] };
        return validateConfig({ kind, config: given }).problems;
      };
      expect(named(200)).toEqual([]);
      expect(named(201)).not.toEqual([]);
    }
  );

  test.each([
    ['of the config', {}, ['a', 'b']],
    ['that fell', { base: 'main', debt: ['a'] }, ['a']],
  ])('a person who adopts keeps the debt %s', (_, known, debt) => {
    const { kind, config } = evolutionLine([]);
    const supervision = inState(start({ kind, config }), 'review', known);
    const event = sent('resolve', { adopt: 'outside', note: '' }, 'r');
    const { memory } = run({
      kind,
      supervision,
      event,
      now: at(0),
    }).supervision;
    expect(memory).toMatchObject({ base: 'outside', debt });
  });
});
