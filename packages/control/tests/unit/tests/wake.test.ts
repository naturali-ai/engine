import {
  type JsonObject,
  type JsonValue,
  type Observation,
  type Supervision,
} from 'src/index';

import { accepted, change, RESTOCK_CONFIG } from '../fixtures/kinds';
import {
  at,
  decided,
  inState,
  level,
  OPENED,
  opened,
  ordered,
  overdue,
  restock,
  run,
  sent,
  start,
} from '../fixtures/supervision';

describe('when the supervision wakes', () => {
  const wakeOf = (args: Parameters<typeof run>[0]) => {
    return run(args).record.decision.wake_at;
  };

  test('one second after the state or the memory changes', () => {
    expect(wakeOf({ kind: restock, supervision: opened(), now: at(5) })).toBe(
      at(6)
    );
    const kind = accepted(
      change({
        kind: 'restock',
        set: {
          '/memory/schema/properties/n': { type: 'integer' },
          '/memory/initial/n': 0,
          '/machine/states/normal/on/tick/rows/1/set': { n: 7 },
        },
      })
    );
    const first = run({
      kind,
      supervision: start({ kind, config: RESTOCK_CONFIG }),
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
        kind: restock,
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
      const then = run({ kind: restock, supervision, now: at(4103), readings });
      expect(decided(then).reason).toBe('restocked');
    }
  });

  test('when an answer about the time that it keeps may change', () => {
    const late: JsonValue = {
      '>=': [{ var: 'now' }, { time_add: [{ var: 'memory.entered_at' }, 100] }],
    };
    const kind = accepted(
      change({
        kind: 'restock',
        set: {
          '/memory/schema/properties/late': {},
          '/memory/initial/late': false,
          '/machine/states/normal/on/tick/rows/1/set': { late },
        },
      })
    );
    const supervision = start({ kind, config: RESTOCK_CONFIG });
    const readings = [level(1, 9)];
    expect(wakeOf({ kind, supervision, now: at(10), readings })).toBe(at(100));
  });

  test('when a refusal compares with the time', () => {
    const kind = accepted(
      change({
        kind: 'restock',
        set: {
          '/machine/states/blind/on/tick/refuse': [
            {
              id: 'early',
              when: {
                '<': [
                  { var: 'now' },
                  { time_add: [{ var: 'memory.entered_at' }, 100] },
                ],
              },
              reason: 'in_review',
            },
          ],
        },
      })
    );
    const supervision = inState(
      start({ kind, config: RESTOCK_CONFIG }),
      'blind'
    );
    const readings = [level(1, 2)];
    expect(wakeOf({ kind, supervision, now: at(10), readings })).toBe(at(100));
    expect(
      run({ kind, supervision, now: at(100), readings }).action
    ).not.toBeNull();
  });

  test('not for a deadline that already passed', () => {
    const kind = accepted(
      change({
        kind: 'restock',
        set: { '/inputs/0/max_age': 5 },
      })
    );
    const supervision = inState(
      start({ kind, config: RESTOCK_CONFIG }),
      'blind'
    );
    const readings = [level(1, 2)];
    expect(wakeOf({ kind, supervision, now: at(10), readings })).toBe(at(600));
  });

  test('at the first of the deadlines, and never in under a second', () => {
    const supervision = ordered();
    expect(wakeOf({ kind: restock, supervision, now: at(20) })).toBe(at(3610));
    expect(wakeOf({ kind: restock, supervision, now: at(3609.5) })).toBe(
      at(3610.5)
    );
    const short = { ...level(15, 2, 2), valid_until: at(300) };
    const settled = { ...supervision, last_settle: null };
    expect(
      wakeOf({
        kind: restock,
        supervision: settled,
        now: at(20),
        readings: [short],
      })
    ).toBe(at(300));
  });

  test('never, when nothing can change by time alone', () => {
    expect(
      wakeOf({ kind: restock, supervision: overdue(), now: at(4000) })
    ).toBeNull();
  });

  test('never, with no clock', () => {
    const row = { id: 'a', when: true, status: 'OK', reason: 'resolved' };
    const kind = accepted(
      change({
        kind: 'restock',
        set: {
          '/inputs': [],
          '/events': { resolve: { class: 'actor' } },
          '/roles/reviewer/events': ['resolve'],
          '/machine/states': { normal: { on: { resolve: { rows: [row] } } } },
        },
        remove: ['/machine/default'],
      })
    );
    const supervision = start({ kind, config: RESTOCK_CONFIG });
    const event = sent('resolve', null, 'r');
    expect(wakeOf({ kind, supervision, now: at(1), event })).toBeNull();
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
        kind: 'restock',
        set: {
          '/machine/states/review_overdue/on/tick/rows/0/when': true,
          '/machine/states/review_overdue/confirm/tick/0/when': {
            or: [guarded, { '>': [{ var: 'now' }, later] }],
          },
        },
      })
    );
    const supervision = inState(
      start({ kind, config: RESTOCK_CONFIG }),
      'review_overdue'
    );
    expect(wakeOf({ kind, supervision, now: at(50) })).toBe(at(100));
    const other = [{ ...level(1, 0), value: { at: 'x', qty: 1 } }];
    const compared = `/machine/states/review_overdue/confirm/tick/0/when`;
    const failing = accepted(
      change({
        kind: 'restock',
        set: {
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
    expect(
      wakeOf({ kind: failing, supervision, now: at(50), readings: other })
    ).toBe(at(100));
    // Still false at the very time it compares with.
    expect(wakeOf({ kind, supervision, now: at(100) })).toBe(at(101));
    expect(decided(run({ kind, supervision, now: at(100.001) })).reason).toBe(
      'restocked'
    );
  });
});

describe('when a supervision that failed wakes', () => {
  const ROW = '/machine/states/normal/on/tick/rows/0';

  const FAILS: JsonValue = { '<': ['x', 1] };

  const LATE: JsonValue = {
    '>=': [{ var: 'now' }, { time_add: [{ var: 'memory.entered_at' }, 100] }],
  };

  /** Each time it wakes, and what it decides then, until it sleeps for good. */
  const courseOf = (args: {
    set?: Record<string, JsonValue>;
    readings: Observation[];
    from?: Supervision;
  }): string[] => {
    const kind = accepted(change({ kind: 'restock', set: args.set }));
    let supervision = args.from ?? start({ kind, config: RESTOCK_CONFIG });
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

  const broken = { ...level(9, 2), value: { qty: 'two' } };

  test('never, when only new evidence would mend it', () => {
    const kind = accepted(
      change({ kind: 'restock', remove: ['/inputs/0/max_age'] })
    );
    const { record } = run({
      kind,
      supervision: start({ kind, config: RESTOCK_CONFIG }),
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
    const readings = [{ ...level(15, 0, 2), value: { qty: 'two' } }];
    expect(
      courseOf({
        set: { '/inputs/0/max_age': 86_400 },
        readings,
        from: ordered(),
      }).slice(0, 3)
    ).toEqual([
      '10 no_reading',
      '15 evaluation_failed',
      '3610 delivery_overdue',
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
      '100 below_min',
    ]);
  });

  test('when the clock may change its mind, though a person failed', () => {
    const kind = accepted(
      change({
        kind: 'restock',
        set: {
          '/memory/schema/properties/n': { type: 'integer' },
          '/memory/initial/n': 0,
          '/machine/default/settle/rows/0/set': { n: 'x' },
        },
      })
    );
    const { record } = run({
      kind,
      supervision: start({ kind, config: RESTOCK_CONFIG }),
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
      change({ kind: 'restock', set: { [`${ROW}/action`]: { late: LATE } } })
    );
    const { record } = run({
      kind,
      supervision: start({ kind, config: RESTOCK_CONFIG }),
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
