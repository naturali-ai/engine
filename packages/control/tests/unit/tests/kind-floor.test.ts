import { floorOnBranch } from '../explorer/floor';
import { describeKind } from '../explorer/holds';
import { withRow } from '../explorer/samples';
import {
  at,
  decided,
  inState,
  reading,
  run,
  sent,
  start,
} from '../fixtures/supervision';

const SCORE = { var: 'inputs.level.value.score' };

const measured = (score: number) => {
  return reading({
    recorded_at: at(1),
    subject: 'repo:1',
    name: 'indicator.score',
    value: { score },
  });
};

describe('an indicator keeps its floor', () => {
  describeKind({
    kind: floorOnBranch().kind,
    worlds: { 'a score that falls and rises': floorOnBranch },
    spare: ['nothing_to_settle'],
    people: ['lower', 'resolve', 'settle'],
    defects: [
      [
        'any measure confirms the correction',
        'a score that falls and rises',
        { remove: ['/inputs/1/causation'] },
        'two corrections alive',
      ],
      [
        'the floor follows the measure down',
        'a score that falls and rises',
        {
          set: { '/machine/states/normal/on/tick/rows/1/set/floor': SCORE },
        },
        'the floor falls, and nobody lowered it',
      ],
      [
        'one correction too many',
        'a score that falls and rises',
        withRow({
          kind: 'floor-on-branch',
          at: 'normal/on/tick/rows',
          id: 'exhausted',
        }),
        'asks for one correction too many',
      ],
      [
        'what a person lowers is not kept',
        'a score that falls and rises',
        withRow({
          kind: 'floor-on-branch',
          at: 'normal/on/lower/rows',
          id: 'lowered',
          change: { set: { attempts: 0 } },
        }),
        'what a person lowers does not fall',
      ],
      [
        'a silent correction is given up by the clock',
        'a score that falls and rises',
        { set: { '/machine/states/fixing/timeout/to': 'normal' } },
        'acts with an action open',
      ],
    ],
  });

  test('the first measure is held to the floor of the config', () => {
    const { kind, config } = floorOnBranch();
    const supervision = start({ kind, config: { ...config, floor: 5 } });
    const now = at(1);
    const readings = [measured(4)];
    expect(decided(run({ kind, supervision, readings, now })).reason).toBe(
      'below_floor'
    );
  });

  test('one above the floor raises it, and gives the attempts back', () => {
    const { kind, config } = floorOnBranch();
    const spent = { floor: 1, attempts: 1 };
    const supervision = inState(start({ kind, config }), 'normal', spent);
    const readings = [measured(2)];
    const result = run({ kind, supervision, readings, now: at(1) });
    expect(decided(result).reason).toBe('raised');
    expect(result.supervision.memory).toMatchObject({ floor: 2, attempts: 0 });
  });

  test('what was measured before a person settles counts no more', () => {
    const { kind, config } = floorOnBranch();
    const supervision = inState(start({ kind, config }), 'review_fix', {
      open_action: 1,
    });
    const input = { outcome: 'cancelled', note: 'n' };
    const event = sent('settle', input, 'r');
    const settled = run({ kind, supervision, event, now: at(1.5) }).supervision;
    const readings = [measured(1)];
    const next = run({ kind, supervision: settled, readings, now: at(2) });
    expect(decided(next).reason).toBe('no_reading');
  });

  test('a measure too old is no measure', () => {
    const { kind, config } = floorOnBranch();
    const supervision = start({ kind, config });
    const readings = [measured(1)];
    const well = run({ kind, supervision, readings, now: at(1) });
    expect(decided(well).reason).toBe('at_floor');
    const late = run({
      kind,
      supervision: well.supervision,
      readings,
      now: at(10),
    });
    expect(decided(late)).toMatchObject({
      reason: 'no_reading',
      state_to: 'blind',
    });
  });
});
