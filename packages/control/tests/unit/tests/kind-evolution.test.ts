import type { JsonObject } from 'src/index';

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
    people: ['resolve', 'settle'],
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
