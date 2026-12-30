import {
  type JsonObject,
  type JsonValue,
  type Kind,
  type Observation,
} from 'src/index';

import { accepted, change, LEVEL_CONFIG } from '../fixtures/kinds';
import {
  at,
  correcting,
  decided,
  inState,
  level,
  levelKind,
  OPENED,
  opened,
  overdue,
  run,
  sent,
  start,
} from '../fixtures/supervision';

describe('when the supervision wakes', () => {
  const wakeOf = (args: Parameters<typeof run>[0]) => {
    return run(args).record.decision.wake_at;
  };

  test('one second after the state or the memory changes', () => {
    expect(wakeOf({ kind: levelKind, supervision: opened(), now: at(5) })).toBe(
      at(6)
    );
    const kind = accepted(
      change({
        kind: 'level',
        set: {
          '/memory/schema/properties/n': { type: 'integer' },
          '/memory/initial/n': 0,
          '/machine/states/normal/on/tick/rows/2/set': { n: 7 },
        },
      })
    );
    const first = run({
      kind,
      supervision: start({ kind, config: LEVEL_CONFIG }),
      now: at(5),
      readings: [level(1, 9)],
    });
    expect(first.record.decision.wake_at).toBe(at(6));
    expect(
      wakeOf({
        kind,
        supervision: first.supervision,
        now: at(6),
        readings: [level(1, 9)],
      })
    ).toBe(at(3601));
  });

  test('when a reading of the future comes to pass', () => {
    const supervision = overdue();
    const early = { ...level(4100, 20, 2), observed_at: at(4103) };
    const raced = { ...level(4103, 20, 2), observed_at: at(4100) };
    for (const observation of [early, raced]) {
      const readings = [observation];
      const before = run({
        kind: levelKind,
        supervision,
        now: at(4101),
        readings,
      });
      expect(before.record.inputs[0]).toMatchObject({
        status: 'missing',
        chosen: [],
        candidates: [{ observation_id: 'obs_2' }],
      });
      expect(before.record.decision.wake_at).toBe(at(4103));
      const then = run({
        kind: levelKind,
        supervision,
        now: at(4103),
        readings,
      });
      expect(decided(then).reason).toBe('back');
    }
  });

  test('when an answer about the time that it keeps may change', () => {
    const late: JsonValue = {
      '>=': [{ var: 'now' }, { time_add: [{ var: 'memory.entered_at' }, 100] }],
    };
    const kind = accepted(
      change({
        kind: 'level',
        set: {
          '/memory/schema/properties/late': { type: 'boolean' },
          '/memory/initial/late': false,
          '/machine/states/normal/on/tick/rows/2/set': { late },
        },
      })
    );
    const supervision = start({ kind, config: LEVEL_CONFIG });
    const readings = [level(1, 9)];
    expect(wakeOf({ kind, supervision, now: at(10), readings })).toBe(at(100));
  });

  test('not for a deadline that already passed', () => {
    const kind = accepted(
      change({
        kind: 'level',
        set: { '/inputs/0/max_age': 5 },
      })
    );
    const supervision = inState(start({ kind, config: LEVEL_CONFIG }), 'blind');
    const readings = [level(1, 2)];
    expect(wakeOf({ kind, supervision, now: at(10), readings })).toBe(at(600));
  });

  test('at the first of the deadlines, and never in under a second', () => {
    const supervision = correcting();
    expect(wakeOf({ kind: levelKind, supervision, now: at(20) })).toBe(
      at(3610)
    );
    expect(wakeOf({ kind: levelKind, supervision, now: at(3609.5) })).toBe(
      at(3610.5)
    );
    const short = { ...level(15, 2, 2), valid_until: at(300) };
    const settled = { ...supervision, last_settle: null };
    expect(
      wakeOf({
        kind: levelKind,
        supervision: settled,
        now: at(20),
        readings: [short],
      })
    ).toBe(at(300));
  });

  test('never, when nothing can change by time alone', () => {
    expect(
      wakeOf({ kind: levelKind, supervision: overdue(), now: at(4000) })
    ).toBeNull();
  });

  test('when a comparison with the time may change its answer', () => {
    const later: JsonValue = { time_add: [{ var: 'memory.entered_at' }, 100] };
    const guarded: JsonValue = {
      and: [
        { '==': [{ var: 'inputs.level.status' }, 'ok'] },
        { '>': [{ var: 'inputs.level.value.at' }, { var: 'now' }] },
      ],
    };
    const kind = accepted(
      change({
        kind: 'level',
        set: {
          '/machine/states/review_overdue/on/tick/rows/0/when': true,
          '/inputs/0/value/properties/at': { type: 'string' },
          '/machine/states/review_overdue/confirm/0/when': {
            or: [guarded, { '>': [{ var: 'now' }, later] }],
          },
        },
      })
    );
    const supervision = inState(
      start({ kind, config: LEVEL_CONFIG }),
      'review_overdue'
    );
    expect(wakeOf({ kind, supervision, now: at(50) })).toBe(at(100));
    const other = [{ ...level(1, 0), value: { at: 'x', level: 1 } }];
    const compared = `/machine/states/review_overdue/confirm/0/when`;
    const failing = accepted(
      change({
        kind: 'level',
        set: {
          '/inputs/0/value/properties/at': { type: 'string' },
          [compared]: {
            or: [
              {
                and: [
                  { is_null: [{ var: 'inputs.level.status' }] },
                  {
                    '>': [
                      { var: 'now' },
                      { time_add: [{ var: 'inputs.level.value.at' }, 1] },
                    ],
                  },
                ],
              },
              { '>': [{ var: 'now' }, later] },
            ],
          },
        },
      })
    );
    const reviewed = inState(
      start({ kind: failing, config: LEVEL_CONFIG }),
      'review_overdue'
    );
    expect(
      wakeOf({
        kind: failing,
        supervision: reviewed,
        now: at(50),
        readings: other,
      })
    ).toBe(at(100));
    // Still false at the very time it compares with.
    expect(wakeOf({ kind, supervision, now: at(100) })).toBe(at(101));
    expect(decided(run({ kind, supervision, now: at(100.001) })).reason).toBe(
      'back'
    );
  });
});

describe('when a supervision that failed wakes', () => {
  const ROW = '/machine/states/normal/on/tick/rows/0';

  const FAILS: JsonValue = { '<': ['x', 1] };

  const LATE: JsonValue = {
    '>=': [{ var: 'now' }, { time_add: [{ var: 'memory.entered_at' }, 100] }],
  };

  const opening = (kind: Kind) => {
    return start({ kind, config: LEVEL_CONFIG });
  };

  /** A level the kind lets in, and no rule can compare. */
  const LETS_TEXT = {
    '/inputs/0/value/properties/level': { type: ['number', 'string'] },
  };

  /** Each time it wakes, and what it decides then, until it sleeps for good. */
  const courseOf = (args: {
    set?: Record<string, JsonValue>;
    readings: Observation[];
    from?: typeof correcting;
  }): string[] => {
    const set = { ...LETS_TEXT, ...args.set };
    const kind = accepted(change({ kind: 'level', set }));
    let supervision = (args.from ?? opening)(kind);
    const course: string[] = [];
    for (let now: string | null = at(10); now !== null;) {
      const { readings } = args;
      const result = run({ kind, supervision, now, readings });
      const { reason, wake_at } = result.record.decision;
      const seconds = (Date.parse(now) - Date.parse(OPENED)) / 1000;
      course.push(`${seconds} ${reason}`);
      supervision = result.supervision;
      now = wake_at;
      if (course.length === 8) return [...course, 'and on'];
    }
    return course;
  };

  const broken = { ...level(9, 2), value: { level: 'two' } };

  test('never, when only new evidence would mend it', () => {
    const kind = accepted(
      change({ kind: 'level', set: LETS_TEXT, remove: ['/inputs/0/max_age'] })
    );
    const { record } = run({
      kind,
      supervision: start({ kind, config: LEVEL_CONFIG }),
      now: at(10),
      readings: [broken],
    });
    expect(record.decision).toMatchObject({
      status: 'CONTROL_INVALID',
      wake_at: null,
    });
  });

  test('when the evidence it cannot read expires', () => {
    expect(courseOf({ readings: [broken] }).slice(0, 2)).toEqual([
      '10 evaluation_failed',
      '3609 no_reading',
    ]);
  });

  test('when another reading comes to pass', () => {
    const next = { ...level(60, 9), stream_id: 'stream_n' };
    expect(courseOf({ readings: [broken, next] }).slice(0, 2)).toEqual([
      '10 evaluation_failed',
      '60 level_ok',
    ]);
  });

  test('at the deadline of the state', () => {
    const readings = [{ ...level(15, 0, 2), value: { level: 'two' } }];
    expect(
      courseOf({
        set: { '/inputs/0/max_age': 86_400 },
        readings,
        from: correcting,
      }).slice(0, 3)
    ).toEqual([
      '10 no_reading',
      '15 evaluation_failed',
      '3610 correction_overdue',
    ]);
  });

  test.each<[string, Record<string, JsonValue>]>([
    ['a condition', { [`${ROW}/when`]: { if: [LATE, true, FAILS] } }],
    [
      'what it remembers',
      {
        '/memory/schema/properties/n': { type: 'integer' },
        '/memory/initial/n': 0,
        [`${ROW}/set`]: { n: { if: [LATE, 1, 'x'] } },
      },
    ],
    ['its action', { [`${ROW}/action`]: { n: { if: [LATE, 1, FAILS] } } }],
  ])('when %s compares with the time', (_name, set) => {
    expect(courseOf({ set, readings: [level(9, 2)] }).slice(0, 2)).toEqual([
      expect.stringMatching(/^10 (evaluation_failed|memory_invalid)$/),
      '100 limit_reached',
    ]);
  });

  test('when the clock may change its mind, though a person failed', () => {
    const kind = accepted(
      change({
        kind: 'level',
        set: {
          '/memory/schema/properties/n': { type: 'integer' },
          '/memory/initial/n': 0,
          '/machine/default/settle/rows/0/set': { n: 'x' },
        },
      })
    );
    const { record } = run({
      kind,
      supervision: start({ kind, config: LEVEL_CONFIG }),
      now: at(10),
      event: sent('settle', { outcome: 'done', note: 'x' }, 'r'),
      readings: [level(9, 9)],
    });
    expect(record.decision).toMatchObject({
      reason: 'memory_invalid',
      wake_at: at(3609),
    });
  });

  test('for no action where none failed', () => {
    const kind = accepted(
      change({ kind: 'level', set: { [`${ROW}/action`]: { late: LATE } } })
    );
    const { record } = run({
      kind,
      supervision: start({ kind, config: LEVEL_CONFIG }),
      now: at(10),
      readings: [level(9, 9)],
    });
    expect(record.decision).toMatchObject({
      reason: 'level_ok',
      wake_at: at(3609),
    });
  });

  test('at no time that moves with it', () => {
    const action: JsonObject = {
      late: LATE,
      soon: { '<': [{ var: 'now' }, { time_add: [{ var: 'now' }, 1] }] },
      fails: FAILS,
    };
    const readings = [{ ...level(9, 2), valid_until: at(200) }];
    expect(
      courseOf({
        set: { [`${ROW}/action`]: action },
        readings,
      }).slice(0, 4)
    ).toEqual([
      '10 evaluation_failed',
      '100 evaluation_failed',
      '101 evaluation_failed',
      '200 no_reading',
    ]);
  });
});
