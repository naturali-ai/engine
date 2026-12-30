import type { JsonObject, JsonValue, Observation, StepResult } from 'src/index';

import { describeKind } from '../explorer/holds';
import { aCeiling, aCeilingThatStays, aFloor } from '../explorer/level';
import { type Edit, withRow } from '../explorer/samples';
import { LEVEL_CONFIG } from '../fixtures/kinds';
import { at, level, reading, run, start } from '../fixtures/supervision';

const { kind } = aCeiling();

const inNormal = (id: string, change: Edit['set']): Edit => {
  return withRow({ kind: 'level', at: 'normal/on/tick/rows', id, change });
};

const IS_MEASURED = { '==': [{ var: 'inputs.level.status' }, 'ok'] };

describe('a level is kept', () => {
  describeKind({
    kind,
    worlds: {
      'a ceiling': aCeiling,
      'a floor': aFloor,
      'a ceiling that stays': aCeilingThatStays,
    },
    spare: [],
    people: ['adjust', 'resolve', 'settle'],
    isPublished: true,
    defects: [
      [
        'a relapse is not counted',
        'a ceiling',
        withRow({
          kind: 'level',
          at: 'relapsed/on/tick/rows',
          id: 'relapsed',
          change: { set: {} },
        }),
        'corrects for ever what does not hold',
      ],
      [
        'a gain moves the aim alone',
        'a ceiling',
        inNormal('gained', {
          set: { aim_at: { var: 'inputs.level.value.level' } },
        }),
        'the limits are not in their place',
      ],
      [
        'any level is a gain',
        'a floor',
        inNormal('gained', { when: IS_MEASURED }),
        'keeps what is no gain',
      ],
      [
        'a gain that somebody asked to keep is lost',
        'a ceiling',
        inNormal('gained', {
          when: { '!': [{ var: 'config.keeps_gains' }] },
        }),
        'a gain is lost',
      ],
      [
        'a gain is kept that nobody asked to keep',
        'a ceiling that stays',
        inNormal('gained', {
          when: {
            '<': [
              { var: 'inputs.level.value.level' },
              { var: 'memory.aim_at' },
            ],
          },
        }),
        'keeps what is no gain',
      ],
      [
        'nobody looks for a relapse as the time to hold ends',
        'a floor',
        withRow({ kind: 'level', at: 'holding/confirm', id: 'slipped' }),
        'says it held, and it did not',
      ],
      [
        'the action asks for what is only good enough',
        'a floor',
        inNormal('reached', { action: { reach: { var: 'memory.back_at' } } }),
        'asks for another level',
      ],
      [
        'any measure says that the level is back',
        'a ceiling',
        withRow({
          kind: 'level',
          at: 'correcting/confirm',
          id: 'back',
          change: { when: IS_MEASURED },
        }),
        'says it is back, and it is not',
      ],
      [
        'a measure after silence is always a reason to act',
        'a floor',
        withRow({ kind: 'level', at: 'blind/confirm', id: 'measured' }),
        'acts, and no limit was reached',
      ],
      [
        'a person may put the limits out of order',
        'a floor',
        {
          set: {
            '/machine/default/adjust/rows/0/when': {
              '==': [{ var: 'event.type' }, 'adjust'],
            },
          },
        },
        'the limits are out of order',
      ],
    ],
  });
});

describe('the numbers of a level', () => {
  /** What is decided of each level, one second after it is measured. */
  const decidedOf = (args: {
    config: JsonObject;
    every: number;
    levels: number[];
  }) => {
    const { every, levels } = args;
    let supervision = start({
      kind,
      config: { ...LEVEL_CONFIG, ...args.config },
    });
    return levels.map((measured, index) => {
      const second = (index + 1) * every;
      const result = run({
        kind,
        supervision,
        now: at(second + 1),
        readings: [level(second, measured, index + 1)],
      });
      ({ supervision } = result);
      const { reason } = result.record.decision;
      return { reason, action: result.action, memory: supervision.memory };
    });
  };

  test('a relapse measured as the time to hold ends is counted', () => {
    const decided = decidedOf({
      config: { hold_for: 600, max_relapses: 1 },
      every: 600,
      levels: [2, 15, 2, 2, 15, 2, 2],
    });
    const reasons = decided.map(({ reason }) => {
      return reason;
    });
    expect(reasons).toEqual([
      'limit_reached',
      'back',
      'slipped',
      'relapsed',
      'back',
      'slipped',
      'does_not_hold',
    ]);
  });

  test.each([
    ['a ceiling', { act_at: 0.09, back_at: 0.08, aim_at: 0.08 }, 0.01, 0.5],
    ['a floor', { act_at: 0.02, back_at: 0.03, aim_at: 0.03 }, 0.29, 0.1],
  ])('%s that kept a gain is back at its aim', (_, limits, gain, bad) => {
    const [gained, acted, back] = decidedOf({
      config: { ...limits, keeps_gains: true },
      every: 10,
      levels: [gain, bad, gain],
    });
    expect(gained.memory).toMatchObject({ aim_at: gain, back_at: gain });
    expect(acted.action).toEqual({ reach: gain });
    expect(back.reason).toBe('back');
  });

  test('a gain that would leave no room between the limits is not kept', () => {
    const limits = { act_at: 60, back_at: 55, aim_at: 50 };
    const [absurd, high] = decidedOf({
      config: { ...limits, keeps_gains: true },
      every: 10,
      levels: [-(2 ** 63), 61],
    });
    expect(absurd).toMatchObject({ reason: 'level_ok', memory: limits });
    expect(high.reason).toBe('limit_reached');
  });
});

describe('a reading that measures nothing', () => {
  /** Below the floor, back, and then a reading of no level while it holds. */
  const holdingThen = (value: JsonValue) => {
    const decided: StepResult[] = [];
    let supervision = start({ kind, config: LEVEL_CONFIG });
    const moves: [number, Observation[]][] = [
      [10, [level(9, 2, 1)]],
      [21, [level(20, 15, 2)]],
      [31, [reading({ recorded_at: at(30), stream_seq: 3, value })]],
      [631, [reading({ recorded_at: at(30), stream_seq: 3, value })]],
      [701, [level(700, 15, 4)]],
    ];
    for (const [second, readings] of moves) {
      decided.push(run({ kind, supervision, now: at(second), readings }));
      ({ supervision } = decided[decided.length - 1]);
    }
    return decided.map(({ record }) => {
      const { reason, state_to } = record.decision;
      return [reason, state_to, record.inputs[0].status];
    });
  };

  test.each<JsonValue>([null, 'text', {}])(
    'a level of %j while it holds is blind, calls a person, and the next good one resumes',
    (value) => {
      expect(holdingThen(value)).toEqual([
        ['limit_reached', 'correcting', 'ok'],
        ['back', 'holding', 'ok'],
        ['no_reading', 'blind', 'invalid'],
        ['meter_silent', 'review_silent', 'invalid'],
        ['meter_back', 'normal', 'ok'],
      ]);
    }
  );
});
