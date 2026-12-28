import type { JsonObject } from 'src/index';

import {
  APART,
  composedAdmission,
  GREEDY,
  ODD,
  PORTS,
  REFUSING,
} from '../explorer/admission';
import { describeKind } from '../explorer/holds';
import { type Edit, withRow } from '../explorer/samples';
import {
  at,
  decided,
  reading,
  run,
  sent,
  start,
} from '../fixtures/supervision';

const answered = (id: string, change?: Edit['set']): Edit => {
  const at = 'answered/on/tick/rows';
  return withRow({ kind: 'composed-admission', at, id, change });
};

const worldOf = (ports: typeof PORTS) => {
  return (edit?: Edit) => {
    return composedAdmission(ports, edit);
  };
};

const TARGET = { var: 'event.input.target' };

const WRONG = 'admits what a port does not allow';

/** A port that refuses is not told from one that allows. */
const deafTo = (port: string): Edit => {
  const { kind } = composedAdmission();
  const rows = kind.machine.states.answered.on.tick.rows.filter(({ id }) => {
    return id !== 'blocked' && id !== 'unknown';
  });
  const others = ['tests', 'manual', 'operation'].filter((name) => {
    return name !== port;
  });
  const blocked = {
    id: 'blocked',
    when: {
      or: others.map((name) => {
        return { '!=': [{ var: `inputs.${name}.value.status` }, 'OK'] };
      }),
    },
    status: 'BLOCKED',
    reason: 'port_blocked',
    to: 'idle',
  };
  const all = JSON.parse(JSON.stringify([rows[0], rows[1], blocked]));
  const rest = JSON.parse(JSON.stringify(rows.slice(2)));
  const at = '/machine/states/answered/on/tick/rows';
  return { set: { [at]: [...all, ...rest] } };
};

describe('every port admits an action', () => {
  describeKind({
    kind: composedAdmission().kind,
    worlds: {
      'ports that agree, or ask': worldOf(PORTS),
      'ports that refuse': worldOf(REFUSING),
      'ports that agree on nothing': worldOf(APART),
      'ports that allow what nobody asked for': worldOf(GREEDY),
      'ports that answer what no rule knows': worldOf(ODD),
    },
    spare: ['nothing_to_settle'],
    people: ['settle'],
    defects: [
      ...['tests', 'manual', 'operation'].map(
        (port, index): [string, string, Edit, string] => {
          return [
            `an answer of ${port} to the round before is taken`,
            port === 'tests' ? 'ports that agree, or ask' : 'ports that refuse',
            { remove: [`/inputs/${index}/causation`] },
            WRONG,
          ];
        }
      ),
      ...['tests', 'manual', 'operation'].map(
        (port): [string, string, Edit, string] => {
          return [
            `${port} refuses, and is not heard`,
            port === 'tests' ? 'ports that agree, or ask' : 'ports that refuse',
            deafTo(port),
            WRONG,
          ];
        }
      ),
      [
        'an answer that no rule knows is a yes',
        'ports that answer what no rule knows',
        answered('unknown'),
        WRONG,
      ],
      [
        'nobody looks whether more is allowed than was asked',
        'ports that allow what nobody asked for',
        answered('over'),
        WRONG,
      ],
      [
        'the answer of a round is kept in the next',
        'ports that agree, or ask',
        withRow({
          kind: 'composed-admission',
          at: 'idle/on/open/rows',
          id: 'collecting',
          change: {
            set: { asked: { var: 'event.input.allow' }, target: TARGET },
          },
        }),
        'keeps the answer of a round',
      ],
      [
        'the target of the round before is kept',
        'ports that agree, or ask',
        withRow({
          kind: 'composed-admission',
          at: 'idle/on/open/rows',
          id: 'collecting',
          change: { set: { asked: { var: 'event.input.allow' }, allowed: [] } },
        }),
        'asks of another target',
      ],
      [
        'one port is enough',
        'ports that agree, or ask',
        answered('eligible', {
          set: { allowed: { var: 'inputs.tests.value.allow' } },
        }),
        WRONG,
      ],
    ],
  });

  /** A round that asks to read and write, and what each port answers in it. */
  const roundOf = (answers: Record<string, JsonObject>) => {
    const { kind, config } = composedAdmission();
    const input = { target: 't', allow: ['read', 'write'] };
    const event = sent('open', input, 'a');
    const opened = start({ kind, config });
    const asked = run({ kind, supervision: opened, event, now: at(1) });
    const readings = ['tests', 'manual', 'operation'].map((port) => {
      return reading({
        recorded_at: at(2),
        stream_id: port,
        subject: 'plan:1',
        name: `port.${port}`,
        value: { status: 'OK', allow: input.allow, ...answers[port] },
        causation: `supervision:sup_1:${asked.supervision.memory.open_action}`,
      });
    });
    const { supervision } = run({
      kind,
      supervision: asked.supervision,
      readings,
      now: at(2),
    });
    return run({ kind, supervision, readings, now: at(2) });
  };

  test.each(['tests', 'manual', 'operation'])(
    'allows no more than %s does',
    (strict) => {
      const ended = roundOf({ [strict]: { allow: ['read'] } });
      expect(decided(ended).reason).toBe('eligible');
      expect(ended.supervision.memory.allowed).toEqual(['read']);
    }
  );

  test.each([
    ['port_review', { tests: { status: 'REVIEW' } }, 'referred'],
    ['port_blocked', { tests: { status: 'BLOCKED' } }],
    ['port_unknown', { tests: { status: 'odd' } }, 'referred'],
    ['port_review', { tests: { allow: ['read', 'delete'] } }, 'referred'],
    [
      'nothing_in_common',
      { tests: { allow: ['read'] }, manual: { allow: ['write'] } },
    ],
    ['eligible', {}],
  ])('the round ends by %s to %j', (reason, answers, state_to = 'idle') => {
    expect(decided(roundOf(answers))).toMatchObject({
      reason,
      state_to,
    });
  });
});
