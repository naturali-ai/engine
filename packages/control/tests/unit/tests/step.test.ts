import {
  commit,
  digest,
  eventProblems,
  type JsonObject,
  type JsonValue,
  type Observation,
  openSupervision,
  step,
  type Supervision,
} from 'src/index';
import { recordDigest } from 'src/supervision/record';
import type { SupervisionEvent } from 'src/supervision/types';

import {
  accepted,
  ANY_VALUE,
  change,
  FOUR_EYES_CONFIG,
  LEVEL_CONFIG,
} from '../fixtures/kinds';
import {
  at,
  COMMITTED_CREATOR,
  correcting,
  decided,
  fourEyes,
  inState,
  level,
  levelKind,
  OPENED,
  opened,
  overdue,
  reading,
  run,
  SALTS,
  sent,
  start,
  tick,
  withdrawal,
} from '../fixtures/supervision';

/** One approval at 2 s orders the change, which has 60 s to be observed. */
const executing = () => {
  const kind = fourEyes;
  let supervision = start({ kind, config: { ...FOUR_EYES_CONFIG, n: 1 } });
  for (const [seconds, event] of [
    [1, sent('propose', { change: 'a' }, 'ana')],
    [2, sent('approve', { proposal: 1 }, 'bia')],
  ] as const) {
    const now = at(seconds);
    supervision = run({ kind, supervision, now, event }).supervision;
  }
  const applied = reading({
    recorded_at: at(3),
    name: 'change.applied',
    value: { applied: true },
    subject: 'repo:1',
    causation: 'supervision:sup_1:2',
  });
  const decide = (args: {
    now?: string;
    event: SupervisionEvent;
    readings: Observation[];
  }) => {
    return run({ now: at(62), ...args, kind, supervision });
  };
  return { decide, applied };
};

describe('the course of a supervision', () => {
  test('acts once below the minimum and opens the action', () => {
    const result = run({
      kind: levelKind,
      supervision: opened(),
      now: at(10),
      readings: [level(9, 2)],
    });
    expect(decided(result)).toEqual({
      status: 'ACT',
      reason: 'limit_reached',
      state_to: 'correcting',
      rule_id: 'reached',
    });
    expect(result.supervision.memory).toMatchObject({
      state: 'correcting',
      entered_at: at(10),
      open_action: 1,
    });
    const again = run({
      kind: levelKind,
      supervision: result.supervision,
      now: at(11),
      readings: [level(9, 2)],
    });
    expect(again.action).toBeNull();
    expect(decided(again).reason).toBe('awaiting_correction');
    expect(again.supervision.memory.open_action).toBe(1);
  });

  test('a rule reads which event it decides', () => {
    const kind = accepted(
      change({
        kind: 'level',
        set: {
          '/machine/states/normal/on/tick/rows/0/when': {
            '==': [{ var: 'event.type' }, 'tick'],
          },
        },
      })
    );
    const supervision = start({ kind, config: LEVEL_CONFIG });
    const readings = [level(9, 9)];
    const result = run({ kind, supervision, now: at(10), readings });
    expect(decided(result).status).toBe('ACT');
  });

  test('evidence closes the action, and beats the deadline', () => {
    const late = run({
      kind: levelKind,
      supervision: correcting(),
      now: at(3610),
      readings: [level(3600, 20, 2)],
    });
    expect(decided(late)).toEqual({
      status: 'OK',
      reason: 'back',
      state_to: 'holding',
      rule_id: 'back',
    });
    expect(late.record.decision.effect).toBe('confirms');
    expect(late.supervision.memory.open_action).toBe(0);
  });

  test('evidence with no action open confirms nothing', () => {
    const supervision = inState(opened(), 'blind');
    const readings = [level(5, 20)];
    const back = run({ kind: levelKind, supervision, now: at(9), readings });
    expect(back.record.decision).toMatchObject({
      rule_id: 'measured',
      state_to: 'normal',
      effect: 'keeps',
    });
  });

  test('says until when the action may be done, and only where it decides one', () => {
    const readings = [level(9, 2)];
    const acted = run({
      kind: levelKind,
      supervision: opened(),
      now: at(10),
      readings,
    });
    // The reading it was decided on expires before the state does.
    expect(acted.record.decision.action_until).toBe(at(3609));
    const { supervision } = acted;
    const kept = run({ kind: levelKind, supervision, now: at(11), readings });
    expect(kept.record.decision).toMatchObject({
      effect: 'keeps',
      action_until: null,
    });
  });

  test('the deadline is exclusive, and beats staying on any event', () => {
    const supervision = correcting();
    const before = run({ kind: levelKind, supervision, now: at(3609.999) });
    expect(before.record.decision.state_to).toBe('correcting');
    const input = { note: 'x' };
    for (const event of [tick, sent('resolve', input, 'r')]) {
      const after = run({ kind: levelKind, supervision, now: at(3610), event });
      expect(decided(after)).toEqual({
        status: 'REVIEW',
        reason: 'correction_overdue',
        state_to: 'review_overdue',
        rule_id: null,
      });
      expect(after.supervision.memory.open_action).toBe(1);
    }
  });

  test('evidence that fails holds the supervision only until the deadline', () => {
    const remove = ['/inputs/0/max_age'];
    const kind = accepted(change({ kind: 'level', set: ANY_VALUE, remove }));
    const readings = [{ ...level(15, 0, 2), value: { level: 'two' } }];
    const supervision = correcting(kind);
    const before = run({ kind, supervision, now: at(3609), readings });
    expect(decided(before)).toMatchObject({
      status: 'CONTROL_INVALID',
      rule_id: 'back',
    });
    const after = run({ kind, supervision, now: at(3610), readings });
    expect(decided(after)).toMatchObject({
      status: 'REVIEW',
      reason: 'correction_overdue',
    });
    const settled = run({
      kind,
      supervision: after.supervision,
      now: at(3700),
      event: sent('settle', { outcome: 'done', note: 'x' }, 'r'),
      readings,
    });
    expect(settled.supervision.memory.open_action).toBe(0);
  });

  test.each<[string, SupervisionEvent]>([
    ['the clock', tick],
    ['a person', sent('propose', { change: 'b' }, 'ana')],
    ['a person who changes nothing', sent('approve', { proposal: 9 }, 'bia')],
  ])('past the deadline %s finds the same evidence', (_, event) => {
    const { decide, applied } = executing();
    const answer = { status: 'OK', reason: 'executed', state_to: 'idle' };
    expect(decided(decide({ event, readings: [applied] }))).toMatchObject(
      answer
    );
    expect(decided(decide({ event, readings: [] }))).toMatchObject({
      status: 'REVIEW',
      reason: 'effect_unconfirmed',
      state_to: 'review',
    });
  });

  test('before the deadline only the clock looks for evidence', () => {
    const { decide, applied } = executing();
    const early = { now: at(61), readings: [applied] };
    const event = sent('propose', { change: 'b' }, 'ana');
    expect(decided(decide({ ...early, event })).reason).toBe('already_open');
    expect(decided(decide({ ...early, event: tick })).reason).toBe('executed');
  });

  test('evidence that a person finds late, and fails, hides no deadline', () => {
    const kind = accepted(
      change({ kind: 'level', remove: ['/inputs/0/max_age'] })
    );
    const event = sent('settle', { outcome: 'done', note: 'x' }, 'r');
    const readings = [{ ...level(15, 0, 2), value: { level: 'two' } }];
    const supervision = correcting(kind);
    const answer = (now: string) => {
      return decided(run({ kind, supervision, now, event, readings })).reason;
    };
    expect(answer(at(3609))).toBe('nothing_to_settle');
    expect(answer(at(3610))).toBe('correction_overdue');
  });

  test('an approval that expires calls until somebody answers', () => {
    const kind = fourEyes;
    const event = sent('propose', { change: 'a' }, 'ana');
    const first = run({
      kind,
      supervision: start({ kind, config: FOUR_EYES_CONFIG }),
      now: at(1),
      event,
    });
    const expired = run({
      kind,
      supervision: first.supervision,
      now: at(61),
    });
    expect(expired.record.decision).toMatchObject({
      meaning: 'calls',
      reason: 'approval_expired',
    });
    const answer = (answering: SupervisionEvent) => {
      const { supervision } = expired;
      const { decision } = run({
        kind,
        supervision,
        now: at(99),
        event: answering,
      }).record;
      return [decision.meaning, decision.reason, decision.state_to];
    };
    expect(answer(tick)).toEqual(['calls', 'in_review', 'expired']);
    expect(answer(event)).toEqual(['waits', 'proposed', 'proposed']);
    expect(answer(sent('settle', { outcome: 'cancelled' }, 'bia'))).toEqual([
      'rests',
      'dismissed',
      'idle',
    ]);
  });

  test('evidence ends a review that nobody answers', () => {
    const { decide, applied } = executing();
    const { supervision } = decide({ event: tick, readings: [] });
    const late = run({
      kind: fourEyes,
      supervision,
      now: at(500),
      readings: [applied],
    });
    expect(decided(late).reason).toBe('executed');
    expect(late.supervision.memory.open_action).toBe(0);
  });

  test('after a person settles, only a new count can order again', () => {
    const settled = run({
      kind: levelKind,
      supervision: overdue(),
      now: at(3700),
      event: sent('settle', { outcome: 'done', note: 'x' }, 'r'),
      readings: [level(3650, 2, 7)],
    });
    expect(settled.supervision.memory).toMatchObject({
      state: 'normal',
      open_action: 0,
    });
    const next = (observation: Observation) => {
      const { supervision } = settled;
      return run({
        kind: levelKind,
        supervision,
        now: at(3900),
        readings: [observation],
      });
    };
    const again = { status: 'ACT', reason: 'limit_reached' };
    // Counted before the settle, recorded before it, or already seen by it.
    for (const old of [
      { ...level(3800, 2, 8), observed_at: at(3699) },
      { ...level(3699, 2, 8), observed_at: at(3700) },
      level(3800, 2, 7),
    ]) {
      expect(decided(next(old)).reason).toBe('no_reading');
    }
    expect(decided(next(level(3700, 2, 8)))).toMatchObject(again);
  });

  test('an approval goes by the first row that is true, and people are distinct', () => {
    const kind = fourEyes;
    const propose = (args: {
      supervision: Supervision;
      type: string;
      user: string;
      input: JsonValue;
    }) => {
      return run({
        kind,
        supervision: args.supervision,
        now: at(1),
        event: sent(args.type, args.input, args.user),
      });
    };
    const first = propose({
      supervision: start({ kind, config: FOUR_EYES_CONFIG }),
      type: 'propose',
      user: 'ana',
      input: { change: 'c' },
    }).supervision;
    expect(first.memory).toMatchObject({ proposal: 1, proposer: 'user:ana' });
    const approve = (supervision: Supervision, user: string, proposal = 1) => {
      return propose({
        supervision,
        type: 'approve',
        user,
        input: { proposal },
      });
    };
    expect(decided(approve(first, 'ana'))).toEqual({
      status: 'WAIT',
      reason: 'proposer_cannot_approve',
      state_to: 'proposed',
      rule_id: 'self',
    });
    expect(decided(approve(first, 'bia', 9)).reason).toBe('wrong_proposal');
    const one = approve(first, 'bia').supervision;
    expect(decided(approve(one, 'bia')).reason).toBe('already_approved');
    const two = approve(one, 'caio');
    expect(decided(two)).toMatchObject({ status: 'ACT', reason: 'approved' });
    expect(two.action).toEqual({ proposal: 1 });
  });
});

describe('a failure that the data causes', () => {
  const invalid = (args: {
    set?: Record<string, JsonValue>;
    readings: Observation[];
  }) => {
    const set = { ...ANY_VALUE, ...args.set };
    const kind = accepted(change({ kind: 'level', set }));
    const supervision = start({ kind, config: LEVEL_CONFIG });
    const result = run({
      kind,
      supervision,
      now: at(10),
      readings: args.readings,
    });
    const { status, reason, rule_id, state_to } = result.record.decision;
    expect({ status, state_to }).toEqual({
      status: 'CONTROL_INVALID',
      state_to: 'normal',
    });
    expect(result.action).toBeNull();
    expect(result.supervision.memory).toEqual(supervision.memory);
    expect(result.supervision).toMatchObject({
      generation: 1,
      head: result.record.digest,
      last_action: null,
      last_settle: null,
    });
    return { reason, rule_id };
  };

  const row = '/machine/states/normal/on/tick/rows/0';

  test('a value of another type', () => {
    expect(
      invalid({ readings: [{ ...level(9, 2), value: { level: 'two' } }] })
    ).toEqual({ reason: 'evaluation_failed', rule_id: 'reached' });
    expect(invalid({ readings: [{ ...level(9, 2), value: 'x' }] })).toEqual({
      reason: 'evaluation_failed',
      rule_id: 'reached',
    });
  });

  test('a condition that is no boolean', () => {
    expect(
      invalid({
        set: { [`${row}/when`]: { var: 'inputs.level.value.level' } },
        readings: [level(9, 2)],
      })
    ).toEqual({ reason: 'evaluation_failed', rule_id: 'reached' });
  });

  test('an action over 16 KiB', () => {
    const text = (length: number) => {
      return [
        { ...level(9, 2), value: { level: 2, text: 'é'.repeat(length) } },
      ];
    };
    const set = {
      [`${row}/action`]: { t: { var: 'inputs.level.value.text' } },
    };
    expect(invalid({ set, readings: text(8 * 1024) })).toEqual({
      reason: 'action_too_large',
      rule_id: 'reached',
    });
  });

  test('of an action and a memory that both fail, the action', () => {
    const set = {
      [`${row}/action`]: { t: { var: 'inputs.level.value.t' } },
      '/memory/schema/properties/last': { type: 'number' },
      '/memory/initial/last': 1,
      [`${row}/set`]: { last: { '+': [{ var: 'inputs.level.value.t' }, 1] } },
    };
    const value = { level: 2, t: 'a'.repeat(16 * 1024) };
    expect(invalid({ set, readings: [{ ...level(9, 2), value }] })).toEqual({
      reason: 'action_too_large',
      rule_id: 'reached',
    });
  });

  test('a memory outside its schema, and a value longer than it holds', () => {
    const remember = (schema: JsonValue) => {
      return {
        '/memory/schema/properties/last': schema,
        '/memory/initial/last': 1,
        [`${row}/set`]: { last: { var: 'inputs.level.value.last' } },
      };
    };
    const readings = (last: JsonValue) => {
      return [{ ...level(9, 2), value: { level: 2, last } }];
    };
    const rule_id = 'reached';
    expect(
      invalid({
        set: remember({ type: 'integer' }),
        readings: readings('x'),
      })
    ).toEqual({ reason: 'memory_invalid', rule_id });
    expect(
      invalid({
        set: remember({ type: ['integer', 'string'], maxLength: 8 }),
        readings: readings('a'.repeat(9)),
      })
    ).toEqual({ reason: 'memory_invalid', rule_id });
    // A text that has no canonical JSON.
    expect(
      invalid({
        set: remember({ type: ['integer', 'string'], maxLength: 8 }),
        readings: readings('a\u0000'),
      })
    ).toEqual({ reason: 'memory_invalid', rule_id });
  });

  test('more than 64 streams, only where the rule reads them', () => {
    const streams = (count: number) => {
      return Array.from({ length: count }, (_, index) => {
        return {
          ...level(3601, 20),
          observation_id: `o${index}`,
          stream_id: `s${index}`,
        };
      });
    };
    const step64 = run({
      kind: levelKind,
      supervision: correcting(),
      now: at(3602),
      readings: streams(64),
    });
    expect(decided(step64).reason).toBe('back');
    const step65 = run({
      kind: levelKind,
      supervision: correcting(),
      now: at(3602),
      readings: streams(65),
    });
    expect(decided(step65)).toEqual({
      status: 'CONTROL_INVALID',
      reason: 'candidates_exceeded',
      state_to: 'correcting',
      rule_id: 'back',
    });
    expect(step65.record.inputs[0]).toMatchObject({
      status: 'unreadable',
      chosen: [],
    });
    const flood = run({
      kind: levelKind,
      supervision: correcting(),
      now: at(3602),
      readings: streams(200),
    });
    expect(flood.record.inputs[0].candidates).toHaveLength(65);
    // A person never depends on a measurement.
    const settled = run({
      kind: levelKind,
      supervision: overdue(),
      now: at(3700),
      event: sent('settle', { outcome: 'done', note: 'x' }, 'r'),
      readings: streams(65),
    });
    expect(decided(settled).reason).toBe('settled');
  });

  test('exactly what fits is no failure', () => {
    const decide = (args: {
      set: Record<string, JsonValue>;
      value: JsonObject;
    }) => {
      const set = { ...ANY_VALUE, ...args.set };
      const kind = accepted(change({ kind: 'level', set }));
      const { record } = run({
        kind,
        supervision: start({ kind, config: LEVEL_CONFIG }),
        now: at(10),
        readings: [{ ...level(9, 2), value: args.value }],
      });
      return record.decision.reason;
    };
    const action = {
      [`${row}/action`]: { t: { var: 'inputs.level.value.t' } },
    };
    const value = (bytes: number) => {
      return { level: 2, t: 'a'.repeat(bytes - '{"t":""}'.length) };
    };
    const full = 16 * 1024;
    expect(decide({ set: action, value: value(full) })).toBe('limit_reached');
    expect(decide({ set: action, value: value(full + 1) })).toBe(
      'action_too_large'
    );
    let deep: JsonValue = 1;
    for (let depth = 0; depth < 64; depth += 1) deep = [deep];
    expect(decide({ set: action, value: { level: 2, t: deep } })).toBe(
      'action_too_large'
    );
  });

  test('a subject that names nothing', () => {
    const set = {
      '/config/properties/other': { type: 'string' },
      '/inputs/0/observation/subject': { var: 'config.other' },
    };
    const kind = accepted(change({ kind: 'level', set }));
    const config = { ...LEVEL_CONFIG, other: '' };
    const { record } = run({
      kind,
      supervision: start({ kind, config }),
      now: at(10),
    });
    expect(record.inputs[0].status).toBe('unreadable');
  });

  test('a query that cannot be asked', () => {
    const set = {
      '/config/properties/sha': {},
      '/inputs/0/observation/revision': { var: 'config.sha' },
    };
    expect(invalid({ set, readings: [level(9, 2)] })).toEqual({
      reason: 'evaluation_failed',
      rule_id: null,
    });
  });
});

describe('the stop', () => {
  const stop = { id: 'stop_1' };

  test('holds what acts, and nothing changes', () => {
    const supervision = opened();
    const held = run({
      kind: levelKind,
      supervision,
      now: at(10),
      readings: [level(9, 2)],
      stop,
    });
    expect(decided(held)).toEqual({
      status: 'HELD',
      reason: 'stopped',
      state_to: 'normal',
      rule_id: 'reached',
    });
    expect(held.action).toBeNull();
    expect(held.record.stop).toEqual(stop);
    expect(held.record.decision.action_commitment).toBeNull();
    expect(held.supervision.memory).toEqual(supervision.memory);
    expect(held.supervision.last_action).toBeNull();
    expect(held.record.decision.wake_at).toBe(at(3609));
  });

  test('keeps the deadline of the state, which still ends it', () => {
    const supervision = inState(opened(), 'blind');
    const decide = (now: number) => {
      return run({
        kind: levelKind,
        supervision,
        now: at(now),
        readings: [level(1, 2)],
        stop,
      });
    };
    const held = decide(599);
    expect(decided(held).status).toBe('HELD');
    expect(held.record.decision.wake_at).toBe(at(600));
    expect(decided(decide(600)).reason).toBe('meter_silent');
  });

  test('holds no evidence, person or wait', () => {
    const closes = run({
      kind: levelKind,
      supervision: correcting(),
      now: at(20),
      readings: [level(15, 20, 2)],
      stop,
    });
    expect(decided(closes).reason).toBe('back');
    const settles = run({
      kind: levelKind,
      supervision: overdue(),
      now: at(3700),
      event: sent('settle', { outcome: 'done', note: 'x' }, 'r'),
      stop,
    });
    expect(decided(settles).reason).toBe('settled');
    expect(settles.supervision.memory.open_action).toBe(0);
    const waits = run({
      kind: levelKind,
      supervision: correcting(),
      now: at(20),
      readings: [level(15, 2, 2)],
      stop,
    });
    expect(decided(waits).reason).toBe('awaiting_correction');
  });
});

describe('close', () => {
  const close = sent('close', null, 'p');

  test('ends the supervision and leaves the memory', () => {
    const supervision = opened();
    const result = run({
      kind: levelKind,
      supervision,
      now: at(5),
      event: close,
    });
    expect(result.record.decision).toEqual({
      status: 'CLOSED',
      meaning: 'rests',
      effect: 'keeps',
      reason: 'closed',
      state_from: 'normal',
      state_to: 'normal',
      rule_id: null,
      action_commitment: null,
      action_until: null,
      wake_at: null,
    });
    expect(result.supervision.memory).toEqual(supervision.memory);
  });

  test('is refused with an action open', () => {
    expect(() => {
      return run({
        kind: levelKind,
        supervision: correcting(),
        now: at(20),
        event: close,
      });
    }).toThrow('an open action');
  });
});

describe('the record', () => {
  const first = () => {
    return run({
      kind: levelKind,
      supervision: opened(),
      now: at(10),
      event: sent('resolve', { note: 'secret' }, 'r'),
      readings: [level(9, 9)],
      seen: { stream_m: 1, stream_z: 4 },
    });
  };

  test('commits to what somebody wrote or is, and shows none of it', () => {
    const { record, supervision } = first();
    const { event, principal } = record;
    expect(Object.keys(record).sort()).toEqual([
      'decision',
      'digest',
      'evaluated_at',
      'event',
      'generation',
      'inputs',
      'memory_commitment',
      'prev',
      'principal',
      'seen',
      'stop',
      'supervision_id',
      'versions',
    ]);
    expect(event).toEqual({
      id_commitment: commit({ value: 'resolve-r', salt: SALTS.event_id }),
      type: 'resolve',
      input_commitment: commit({
        value: { note: 'secret' },
        salt: SALTS.input,
      }),
      cause: null,
    });
    expect(principal).toEqual({
      kind: 'human',
      commitment: commit({
        value: {
          type: 'user',
          id: 'r',
          identity: 'user:r',
          acts_for: null,
        },
        salt: SALTS.principal,
      }),
    });
    expect(record.versions).toEqual({
      evaluator: 'control/1',
      kind: { key: 'level', version: 1, digest: supervision.kind_digest },
      config_commitment: supervision.config_commitment,
    });
    expect(record.memory_commitment).toBe(
      commit({ value: supervision.memory, salt: SALTS.memory })
    );
    expect(record.inputs[0].candidates).toEqual([
      {
        observation_id: 'obs_1',
        stream_seq: 1,
        commitment: 'sha256s:value',
        observer: { kind: 'service', commitment: 'sha256s:observer' },
        withdrawn_by: null,
      },
    ]);
    expect(record.seen).toEqual({ stream_m: 1, stream_z: 4 });
    expect(JSON.stringify(record)).not.toMatch(/secret|user:r|"level":\d/);
  });

  test('commits to the action it decided', () => {
    const kind = { ...levelKind, version: 7 };
    const { record, action } = run({
      kind,
      supervision: start({ kind, config: LEVEL_CONFIG }),
      now: at(10),
      readings: [level(9, 2)],
    });
    expect(record.decision.action_commitment).toBe(
      commit({ value: action, salt: SALTS.action })
    );
    expect(record.versions.kind.version).toBe(7);
  });

  test('a clock commits to no event id', () => {
    const { record } = run({
      kind: levelKind,
      supervision: opened(),
      now: at(1),
    });
    expect(record.event.id_commitment).toBeNull();
  });

  test('follows the genesis, then the record before it', () => {
    const supervision = opened();
    expect(supervision.head).toBe(
      digest({
        supervision_id: supervision.supervision_id,
        kind_digest: supervision.kind_digest,
        evaluator: 'control/1',
        config_commitment: supervision.config_commitment,
        creator: COMMITTED_CREATOR,
        created_at: OPENED,
      })
    );
    const one = run({ kind: levelKind, supervision, now: at(1) });
    const two = run({
      kind: levelKind,
      supervision: one.supervision,
      now: at(2),
    });
    expect(one.record).toMatchObject({ generation: 1, prev: supervision.head });
    expect(two.record).toMatchObject({
      generation: 2,
      prev: one.record.digest,
    });
    expect(recordDigest(two.record)).toBe(two.record.digest);
    expect(recordDigest({ ...two.record, evaluated_at: at(3) })).not.toBe(
      two.record.digest
    );
  });

  test('the same arguments give the same bytes, and change none of them', () => {
    const args = {
      kind: levelKind,
      supervision: opened(),
      event: tick,
      candidates: { level: [level(9, 2), { ...level(8, 3), stream_id: 'b' }] },
      seen: { stream_m: 1 },
      stop: null,
      now: at(10),
      salts: SALTS,
    };
    const before = JSON.stringify(args);
    expect(JSON.stringify(step(args))).toBe(JSON.stringify(step(args)));
    expect(JSON.stringify(args)).toBe(before);
  });
});

describe('what the host owes', () => {
  test.each([
    ['', 1],
    ['a', 0],
    ['a'.repeat(256), 0],
    ['a'.repeat(257), 1],
    ['\ud800', 1],
    ['a\u0000b', 1],
  ])('reads the id of an event', (id, problems) => {
    const input = { note: 'x' };
    expect(
      eventProblems({ kind: levelKind, id, type: 'resolve', input })
    ).toHaveLength(problems);
  });

  test('declares no event by an inherited name', () => {
    const asked = { kind: levelKind, id: null, input: null };
    expect(eventProblems({ ...asked, type: 'constructor' })).toHaveLength(1);
  });

  test('refuses the input of an event that takes none, as a whole', () => {
    const asked = { kind: levelKind, id: null, type: 'tick' };
    expect(eventProblems({ ...asked, input: null })).toEqual([]);
    expect(eventProblems({ ...asked, input: {} })).toMatchObject([{ at: '' }]);
  });

  test('reads no event for a kind of another evaluator', () => {
    const kind = Object.assign({}, levelKind, { evaluator: 'control/9' });
    expect(() => {
      return eventProblems({ kind, id: null, type: 'tick', input: null });
    }).toThrow('only control/1');
  });

  test('an input it accepted never makes the step throw', () => {
    const kind = accepted(
      change({
        kind: 'level',
        set: { '/events/resolve/input/properties/note': {} },
      })
    );
    const nested = (levels: number): JsonObject => {
      let note: JsonValue = 1;
      for (let depth = 1; depth < levels; depth += 1) note = [note];
      return { note };
    };
    const supervision = start({ kind, config: LEVEL_CONFIG });
    const problems = (input: JsonValue) => {
      return eventProblems({ kind, id: 'e', type: 'resolve', input });
    };
    expect(problems(nested(64))).toEqual([]);
    run({
      kind,
      supervision,
      now: at(1),
      event: sent('resolve', nested(64), 'r'),
    });
    expect(problems(nested(65))).toHaveLength(1);
    const sized = (bytes: number) => {
      return { note: 'a'.repeat(bytes - '{"note":""}'.length) };
    };
    expect(problems(sized(16 * 1024))).toEqual([]);
    expect(problems(sized(16 * 1024 + 1))).toHaveLength(1);
  });

  test.each<[string, Partial<Parameters<typeof run>[0]>, string]>([
    ['a time in another form', { now: '2026-01-01T10:00:01Z' }, 'time'],
    [
      'a reading with a time in another form',
      { readings: [{ ...level(1, 1), valid_until: '2026-01-02' }] },
      'time',
    ],
    [
      'a reading observed at a time in another form',
      { readings: [{ ...level(1, 1), observed_at: '2026-01-02' }] },
      'time',
    ],
    ['an id nobody can write', { event: { ...tick, id: '\ud800' } }, 'id'],
    [
      'two readings of one stream',
      { readings: [level(9, 9), level(8, 9)] },
      'two readings',
    ],
    [
      'a reading from after what was seen of its stream',
      { readings: [level(9, 9, 5)], seen: { stream_m: 4 } },
      'was seen',
    ],
    [
      'a reading withdrawn after what was seen of its stream',
      {
        readings: [{ ...level(9, 9), withdrawn_by: withdrawal(2) }],
        seen: { stream_m: 1 },
      },
      'was seen',
    ],
    [
      'a reading withdrawn by an id alone',
      { readings: [Object.assign(level(9, 9), { withdrawn_by: 'obs_w' })] },
      '/withdrawn_by',
    ],
    [
      'a reading that withdraws itself',
      {
        readings: [{ ...level(9, 9), withdrawn_by: withdrawal(2, 'obs_1') }],
      },
      'withdrawn before',
    ],
    [
      'a reading withdrawn at its own place',
      {
        readings: [{ ...level(9, 9), withdrawn_by: withdrawal(1) }],
      },
      'withdrawn before',
    ],
    ['an event nobody declared', { event: { ...tick, type: 'x' } }, 'x'],
    [
      'an input the event refuses',
      { event: sent('resolve', { note: 1 }, 'r') },
      '/note',
    ],
    [
      'an input for an event that takes none',
      { event: { ...tick, input: {} } },
      'no input',
    ],
    ['a time before the last decision', { now: at(-1) }, 'before the last'],
    [
      'a sender with no role',
      { event: sent('close', null, 'r') },
      'has no role',
    ],
    [
      'the event of a closed supervision',
      { supervision: { ...opened(), closed: true } },
      'closed',
    ],
    [
      'the kind of another supervision',
      { kind: { ...levelKind, version: 9 } },
      'another kind',
    ],
    [
      'a kind of another evaluator',
      { kind: Object.assign({}, levelKind, { evaluator: 'control/9' }) },
      'control/1',
    ],
    [
      'a principal with a field of its own',
      { event: { ...tick, principal: { ...tick.principal, ...{ note: 1 } } } },
      '/event/principal/note',
    ],
    ['a place below zero', { seen: { stream_m: -1 } }, '/seen/stream_m'],
    ['a stream with no first', { readings: [level(9, 9, 0)] }, 'must be >= 1'],
    [
      'an input over 16 KiB',
      { event: sent('resolve', { note: 'é'.repeat(9000) }, 'r') },
      '16384',
    ],
  ])('throws for %s', (_name, edit, message) => {
    expect(() => {
      return run({
        kind: levelKind,
        supervision: opened(),
        now: at(10),
        ...edit,
      });
    }).toThrow(message);
  });

  test('throws for a salt that hides nothing', () => {
    expect(() => {
      return step({
        kind: levelKind,
        supervision: opened(),
        event: tick,
        candidates: {},
        seen: {},
        stop: null,
        now: at(1),
        salts: { ...SALTS, event_id: new Uint8Array(0) },
      });
    }).toThrow('a salt');
  });

  test.each<[string, JsonObject, string]>([
    [
      'a kind',
      { kind: { ...levelKind, format: 'kind/2' } },
      'the kind: /format',
    ],
    ['a config', { config: {} }, 'the config: /'],
    ['a time, before its kind,', { created_at: 'x', kind: {} }, 'a time is'],
  ])('opens nothing with %s that is refused', (_, edit, message) => {
    expect(() => {
      return openSupervision({
        supervision_id: 'sup_1',
        kind: levelKind,
        config: LEVEL_CONFIG,
        config_salt: SALTS.input,
        creator: COMMITTED_CREATOR,
        created_at: OPENED,
        ...edit,
      });
    }).toThrow(message);
  });
});
