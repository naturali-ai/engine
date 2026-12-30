import {
  digest,
  inputQueries,
  type JsonObject,
  type JsonValue,
  type Observation,
  step,
  type Supervision,
  watchedReadings,
} from 'src/index';

import { evolutionLine } from '../explorer/evolution';
import { changeGate } from '../explorer/gate';
import { aCeiling } from '../explorer/level';
import { quorumPublication } from '../explorer/quorum';
import { fourEyes as fourEyesOf } from '../explorer/samples';
import {
  accepted,
  change,
  FOUR_EYES_CONFIG,
  LEVEL_CONFIG,
} from '../fixtures/kinds';
import {
  at,
  correcting,
  decided,
  fourEyes,
  inState,
  level,
  levelKind,
  OPENED,
  opened,
  reading,
  run,
  SALTS,
  start,
  tick,
  withdrawal,
} from '../fixtures/supervision';

describe('inputs', () => {
  const REVISIONED = accepted(
    change({
      kind: 'level',
      set: {
        '/config/properties/sha': { type: 'string' },
        '/inputs/0/observation/revision': { var: 'config.sha' },
        '/inputs/0/max_age': 1800,
      },
    })
  );

  const LEVEL = {
    observation: {
      subject: { var: 'config.subject' },
      name: 'level',
    },
    observer: 'meter',
    since: 'last_settle',
    pick: 'latest',
    name: 'level',
    value: levelKind.inputs[0].value,
  };

  /** Two readings that are `ok` make it act. */
  const QUORUM: JsonValue = {
    '>=': [
      {
        len: [
          {
            filter: [
              { var: 'inputs.level.value' },
              { '==': [{ var: 'item.status' }, 'ok'] },
            ],
          },
        ],
      },
      2,
    ],
  };
  const LISTED = accepted(
    change({
      kind: 'level',
      set: {
        '/inputs/0/pick': 'all',
        '/machine/states/normal/on/tick/rows/0/when': QUORUM,
        '/machine/states/normal/on/tick/rows/0/action': { reach: 1 },
        '/machine/states/blind/on/tick/rows/0/action': { reach: 1 },
        '/machine/states/correcting/confirm/0/when': QUORUM,
        '/machine/states/review_overdue/confirm/0/when': QUORUM,
        '/machine/states/review_silent/confirm/0/when': QUORUM,
        '/machine/states/blind/confirm/0/when': { '==': [1, 2] },
        '/machine/states/holding/confirm/0/when': QUORUM,
        '/machine/states/relapsed/on/tick/rows/1/when': QUORUM,
        // A list of readings has no level to keep.
        '/machine/states/normal/on/tick/rows/1': {
          id: 'gained',
          when: false,
          status: 'OK',
          reason: 'gained',
        },
      },
    })
  );

  test('asks for observers of the kinds the role names', () => {
    const principal_kind = ['human', 'service'];
    const set = { '/roles/meter/principal_kind': principal_kind };
    const kind = accepted(change({ kind: 'level', set }));
    const supervision = opened();
    expect(inputQueries({ kind, supervision, event: tick })).toEqual({
      level: expect.objectContaining({
        observers: LEVEL_CONFIG.roles.meter,
        principal_kind,
      }),
    });
  });

  test('the validity table: only fresh evidence of this revision acts', () => {
    const supervision = start({
      kind: REVISIONED,
      config: { ...LEVEL_CONFIG, sha: 'a' },
    });
    const minutes = [0, 14, 15, 29, 30, 31];
    const recorded = 60;
    const modes: Record<string, (now: number) => Partial<Observation> | null> =
      {
        same: () => {
          return {};
        },
        changed: () => {
          return { revision: 'b' };
        },
        withdrawn: () => {
          return { withdrawn_by: withdrawal(2) };
        },
        renewed: (now) => {
          return { recorded_at: at(now), observed_at: at(now) };
        },
        shorter: () => {
          return { valid_until: at(recorded + 60) };
        },
        missing: () => {
          return null;
        },
      };
    let acted = 0;
    for (const age of minutes) {
      for (const [mode, edit] of Object.entries(modes)) {
        const now = recorded + age * 60;
        const changed = edit(now);
        const observation = reading({
          recorded_at: at(recorded),
          revision: 'a',
          value: { level: 2 },
          ...changed,
        });
        const result = run({
          kind: REVISIONED,
          supervision,
          now: at(now),
          readings: changed ? [observation] : [],
        });
        const expected =
          mode === 'renewed' ||
          (mode === 'same' && age < 30) ||
          (mode === 'shorter' && age < 1);
        expect({ mode, age, acts: result.action !== null }).toEqual({
          mode,
          age,
          acts: expected,
        });
        acted += Number(expected);
      }
    }
    expect(acted).toBe(11);
  });

  test.each([
    ['its age, before what it says', 3600, 9000, 3609],
    ['what it says, before its age', 3600, 100, 100],
    ['its age alone', 3600, null, 3609],
    ['what it says alone', undefined, 9000, 9000],
    ['nothing', undefined, null, null],
  ])('a reading ends by %s', (_, max_age, valid, end) => {
    const edit = max_age
      ? { set: { '/inputs/0/max_age': max_age } }
      : { remove: ['/inputs/0/max_age'] };
    const kind = accepted(change({ kind: 'level', ...edit }));
    const supervision = start({ kind, config: LEVEL_CONFIG });
    const statusAt = (now: string) => {
      const valid_until = valid ? at(valid) : null;
      const readings = [{ ...level(9, 9), valid_until }];
      const [input] = run({ kind, supervision, now, readings }).record.inputs;
      expect(input.deadline).toBe(end ? at(end) : null);
      return input.status;
    };
    const last = end ?? 1e6;
    expect(statusAt(at(last - 0.001))).toBe('ok');
    expect(statusAt(at(last))).toBe(end ? 'expired' : 'ok');
  });

  test('the newest reading answers, though it is over and another is ok', () => {
    const readings = [
      { ...level(8, 9), stream_id: 'new', valid_until: at(9) },
      { ...level(5, 9), stream_id: 'old', observation_id: 'old' },
    ];
    const supervision = opened();
    const { record } = run({
      kind: levelKind,
      supervision,
      now: at(10),
      readings,
    });
    expect(record.inputs[0]).toMatchObject({
      status: 'expired',
      chosen: ['obs_1'],
    });
  });

  test('what an input asks for reads who sends the event', () => {
    const kind = accepted(
      change({
        kind: 'level',
        set: {
          '/inputs/0/observation/revision': { var: 'event.principal.id' },
        },
        // A confirm reads nothing the sender chooses.
        remove: [
          'blind',
          'correcting',
          'holding',
          'review_overdue',
          'review_silent',
        ].map((state) => {
          return `/machine/states/${state}/confirm`;
        }),
      })
    );
    const supervision = start({ kind, config: LEVEL_CONFIG });
    const queries = inputQueries({ kind, supervision, event: tick });
    expect(queries.level.revision).toBe(tick.principal.id);
  });

  test('a list ends with the first of those that are ok, wherever it is', () => {
    const from = (id: string, observed: number, until: number) => {
      return {
        ...level(observed, 9),
        observation_id: id,
        stream_id: id,
        valid_until: at(until),
      };
    };
    const inputOf = (readings: Observation[]) => {
      const kind = LISTED;
      const supervision = start({ kind, config: LEVEL_CONFIG });
      const { record } = run({ kind, supervision, now: at(10), readings });
      const { status, deadline } = record.inputs[0];
      return { status, deadline };
    };
    const over = from('over', 8, 9);
    const long = from('long', 7, 500);
    const short = from('short', 6, 300);
    const ok = { status: 'ok', deadline: at(300) };
    expect(inputOf([long, short])).toEqual(ok);
    // The newest is over, and the list is not.
    expect(inputOf([over, long, short])).toEqual(ok);
    expect(inputOf([over])).toEqual({ status: 'expired', deadline: null });
  });

  test('a config says which readings wake its supervision, as a step asks for them', () => {
    const [level] = levelKind.inputs;
    const observation = { subject: { var: 'config.other' }, name: 'n' };
    const kind = accepted(
      change({
        kind: 'level',
        set: {
          '/config/properties/other': { type: 'string' },
          '/inputs': [level, { ...level, name: 'other', observation }],
        },
      })
    );
    const watched = (other: JsonObject) => {
      const config = { ...LEVEL_CONFIG, ...other };
      const supervision = start({ kind, config });
      const readings = watchedReadings({ kind, config });
      const queries = inputQueries({ kind, supervision, event: tick });
      expect(readings).toMatchObject(
        Object.values(queries).map(({ subject, name, observers }) => {
          return { subject, name, observers };
        })
      );
      return readings.slice(1);
    };
    const at = '/inputs/1/observation/subject';
    expect(watched({ other: 'x' })).toEqual([
      { at, subject: 'x', name: 'n', observers: LEVEL_CONFIG.roles.meter },
    ]);
    expect(watched({ other: '' })).toEqual([]);
    expect(watched({})).toEqual([]);
  });

  test('what an input asks for reads the generation being decided', () => {
    const revision = {
      if: [{ '==': [{ var: 'generation' }, 2] }, 'second', 'other'],
    };
    const kind = accepted(
      change({
        kind: 'level',
        set: { '/inputs/0/observation/revision': revision },
      })
    );
    const supervision = start({ kind, config: LEVEL_CONFIG });
    const asked = [0, 1, 2].map((generation) => {
      const queries = inputQueries({
        kind,
        supervision: { ...supervision, generation },
        event: tick,
      });
      return queries.level.revision;
    });
    expect(asked).toEqual(['other', 'second', 'other']);
  });

  test.each<[string, Partial<Observation>]>([
    ['another subject', { subject: 'store:2' }],
    ['another name', { name: 'stock.other' }],
    ['recorded before the supervision', { recorded_at: at(-1) }],
    [
      'an agent',
      {
        observer: {
          type: 'service',
          id: 'm',
          kind: 'agent',
          identity: 'svc:m',
        },
      },
    ],
    [
      'who has not the role',
      {
        observer: {
          type: 'service',
          id: 'z',
          kind: 'service',
          identity: 'svc:m',
        },
      },
    ],
  ])('a reading of %s is no candidate', (_name, edit) => {
    const { record, action } = run({
      kind: levelKind,
      supervision: opened(),
      now: at(10),
      readings: [{ ...level(9, 2), ...edit }],
    });
    expect(action).toBeNull();
    expect(record.inputs).toEqual([
      {
        name: 'level',
        status: 'missing',
        chosen: [],
        deadline: null,
        candidates: [],
      },
    ]);
  });

  test.each<[string, Partial<Observation>]>([
    ['revision', { revision: 'b' }],
    ['name', { revision: 'a', name: 'stock.other' }],
  ])('refuses another %s, though the host finds it', (_name, edit) => {
    const { record } = step({
      kind: REVISIONED,
      supervision: start({
        kind: REVISIONED,
        config: { ...LEVEL_CONFIG, sha: 'a' },
      }),
      event: tick,
      candidates: { level: [{ ...level(9, 2), ...edit }] },
      seen: { stream_m: 1 },
      stop: null,
      now: at(10),
      salts: SALTS,
    });
    expect(record.inputs).toMatchObject([
      { status: 'missing', candidates: [] },
    ]);
  });

  test('before the first action, no reading is since the last', () => {
    const kind = accepted(
      change({ kind: 'level', set: { '/inputs/0/since': 'last_action' } })
    );
    const { record } = step({
      kind,
      supervision: start({ kind, config: LEVEL_CONFIG }),
      event: tick,
      candidates: { level: [level(9, 2)] },
      seen: { stream_m: 1 },
      stop: null,
      now: at(10),
      salts: SALTS,
    });
    expect(record.inputs).toMatchObject([
      { status: 'missing', candidates: [] },
    ]);
  });

  test.each<[string, JsonValue]>([
    ['status', 'ok'],
    ['value.level', 9],
    ['revision', 'a'],
    ['observed_at', at(8)],
    ['recorded_at', at(9)],
    ['deadline', at(60)],
    ['observation_id', 'obs_1'],
    ['observer.type', 'service'],
    ['observer.id', 'm'],
    ['observer.kind', 'service'],
    ['observer.identity', 'svc:m'],
  ])('a rule reads the %s of a reading', (field, value) => {
    const when = { '==': [{ var: `inputs.level.${field}` }, value] };
    const kind = accepted(
      change({
        kind: 'level',
        set: { '/machine/states/normal/on/tick/rows/0/when': when },
      })
    );
    const said = { observed_at: at(8), valid_until: at(60), revision: 'a' };
    const { action } = run({
      kind,
      supervision: start({ kind, config: LEVEL_CONFIG }),
      now: at(10),
      readings: [{ ...level(9, 9), ...said }],
    });
    expect(action).not.toBeNull();
  });

  test('evidence is as old as the measure, however late it is recorded', () => {
    const kind = accepted(
      change({ kind: 'level', set: { '/inputs/0/max_age': 5 } })
    );
    const measured = (seconds: number) => {
      const { record, action } = run({
        kind,
        supervision: start({ kind, config: LEVEL_CONFIG }),
        now: at(10),
        readings: [{ ...level(10, 2), observed_at: at(seconds) }],
      });
      const { status, deadline } = record.inputs[0];
      return { status, deadline, isActing: action !== null };
    };
    expect(measured(5)).toEqual({
      status: 'expired',
      deadline: at(10),
      isActing: false,
    });
    expect(measured(5.001)).toEqual({
      status: 'ok',
      deadline: at(10.001),
      isActing: true,
    });
  });

  test('the last measure of all streams counts, not the last to arrive', () => {
    const from = (stream: string, observed: number, recorded: number) => {
      return {
        ...level(recorded, 9),
        observed_at: at(observed),
        observation_id: stream,
        stream_id: stream,
      };
    };
    const chosen = (readings: Observation[]) => {
      const supervision = opened();
      const { record } = run({
        kind: levelKind,
        supervision,
        now: at(10),
        readings,
      });
      return record.inputs[0].chosen;
    };
    expect(chosen([from('late', 1, 9), from('newer', 5, 5)])).toEqual([
      'newer',
    ]);
    // Of two of the same instant, the last recorded; then the id tells.
    expect(chosen([from('a', 5, 6), from('b', 5, 7)])).toEqual(['b']);
  });

  test('evidence that closes an action is no settle', () => {
    const { supervision } = run({
      kind: levelKind,
      supervision: correcting(),
      now: at(20),
      readings: [level(15, 20, 2)],
    });
    expect(supervision.last_settle).toBeNull();
    expect(supervision.last_action?.generation).toBe(1);
  });

  test('a cause confirms its own action, and no other', () => {
    const kind = fourEyes;
    const supervision: Supervision = {
      ...inState(start({ kind, config: FOUR_EYES_CONFIG }), 'executing', {
        open_action: 4,
      }),
      generation: 4,
      last_action: { generation: 4, evaluated_at: OPENED, seen: { s: 3 } },
    };
    const confirms = (
      edit: Partial<Observation>,
      from: Supervision = supervision
    ) => {
      const effect = reading({
        recorded_at: at(1),
        stream_id: 's',
        stream_seq: 4,
        subject: 'repo:1',
        name: 'change.applied',
        causation: 'supervision:sup_1:4',
        ...edit,
      });
      const { record } = run({
        kind,
        supervision: from,
        now: at(5),
        readings: [effect],
      });
      return record.decision.reason === 'executed';
    };
    expect(confirms({})).toBe(true);
    expect(confirms({ causation: null })).toBe(false);
    expect(confirms({ causation: 'supervision:sup_1:3' })).toBe(false);
    expect(confirms({ stream_seq: 3 })).toBe(false);
    expect(confirms({}, { ...supervision, last_action: null })).toBe(false);
    // Decisions that take no action leave the cause as it was.
    const later = { ...supervision, generation: 6 };
    expect(confirms({}, later)).toBe(true);
    expect(confirms({ causation: 'supervision:sup_1:6' }, later)).toBe(false);
  });

  test('a stream the action did not see counts only from its time', () => {
    const kind = accepted(
      change({ kind: 'level', set: { '/inputs/0/since': 'last_action' } })
    );
    const supervision = { ...correcting(), kind_digest: digest(kind) };
    const reason = (seconds: number, observed_at = at(seconds)) => {
      const other = {
        ...level(seconds, 20),
        observed_at,
        stream_id: 'stream_other',
      };
      return decided(run({ kind, supervision, now: at(20), readings: [other] }))
        .reason;
    };
    expect(reason(9.999)).toBe('no_reading');
    expect(reason(10)).toBe('back');
    // However early it was measured.
    expect(reason(10, at(1))).toBe('back');
  });

  test('takes the last of all streams, in whatever order', () => {
    const supervision = opened();
    const readings = [
      { ...level(5, 2, 90), observation_id: 'a', stream_id: 'a' },
      { ...level(8, 9, 1), observation_id: 'b', stream_id: 'b' },
      {
        ...level(9, 2, 1),
        observation_id: 'c',
        stream_id: 'c',
        withdrawn_by: withdrawal(2, 'd'),
      },
    ];
    const one = run({ kind: levelKind, supervision, now: at(10), readings });
    const other = run({
      kind: levelKind,
      supervision,
      now: at(10),
      readings: readings.toReversed(),
    });
    expect(one.record.inputs[0].chosen).toEqual(['b']);
    expect(one.record.inputs[0].candidates[0].withdrawn_by).toEqual(
      withdrawal(2, 'd')
    );
    const tied = ['z', 'y'].map((id) => {
      return { ...level(9, 9), observation_id: id, stream_id: id };
    });
    const { record } = run({
      kind: levelKind,
      supervision,
      now: at(10),
      readings: tied,
    });
    expect(record.inputs[0].chosen).toEqual(['y']);
    expect(other).toEqual(one);
  });

  test('a list keeps the status of each, and is ok if one is', () => {
    const kind = LISTED;
    const supervision = start({ kind, config: LEVEL_CONFIG });
    const from = (stream: string, edit: Partial<Observation> = {}) => {
      return {
        ...level(5, 2),
        observation_id: stream,
        stream_id: stream,
        ...edit,
      };
    };
    const withdrawn = from('c', { withdrawn_by: withdrawal(2, 'd') });
    const decide = (readings: Observation[]) => {
      return run({ kind, supervision, now: at(10), readings }).record;
    };
    expect(decide([from('a'), from('b'), withdrawn])).toMatchObject({
      decision: { status: 'ACT' },
      inputs: [{ status: 'ok', chosen: ['a', 'b', 'c'], deadline: at(3605) }],
    });
    expect(decide([from('a'), withdrawn]).decision.status).toBe('OK');
    expect(decide([withdrawn])).toMatchObject({
      decision: { reason: 'no_reading' },
      inputs: [{ status: 'withdrawn' }],
    });
  });

  test('the value of evidence that is not ok cannot be read', () => {
    const kind = accepted(
      change({
        kind: 'level',
        set: {
          '/machine/states/blind/confirm/0/when': {
            is_null: [{ var: 'inputs.level.value' }],
          },
        },
      })
    );
    const { record } = run({
      kind,
      supervision: inState(start({ kind, config: LEVEL_CONFIG }), 'blind'),
      now: at(20),
      readings: [{ ...level(1, 9), valid_until: at(10) }],
    });
    expect(record.inputs[0].status).toBe('expired');
    expect(record.decision.rule_id).toBe('measured');
  });

  test('what a handler needs is a set, in whatever order it is listed', () => {
    const { observation, ...input } = LEVEL;
    const asks = (name: string, subject: JsonValue, reading: string) => {
      return { ...input, name, observation: { subject, name: reading } };
    };
    const reasonOf = (needs: string[]) => {
      const kind = accepted(
        change({
          kind: 'level',
          set: {
            '/config/properties/nobody': { type: 'string' },
            '/inputs': [
              { ...input, observation },
              asks('crowd', observation.subject, 'stock.count'),
              asks('blank', { var: 'config.nobody' }, 'level'),
            ],
            '/machine/states/normal/on/tick/needs': needs,
          },
        })
      );
      const { record } = run({
        kind,
        supervision: start({
          kind,
          config: { ...LEVEL_CONFIG, nobody: '' },
        }),
        now: at(20),
        readings: Array.from({ length: 65 }, (_, index) => {
          return {
            ...level(9, 2),
            name: 'stock.count',
            stream_id: `s${index}`,
          };
        }),
      });
      return record.decision.reason;
    };
    expect(reasonOf(['level'])).toBe('no_reading');
    for (const needs of [
      ['level', 'crowd'],
      ['crowd', 'level'],
    ]) {
      expect(reasonOf(needs)).toBe('candidates_exceeded');
    }
    for (const needs of [
      ['blank', 'crowd'],
      ['crowd', 'blank'],
    ]) {
      expect(reasonOf(needs)).toBe('evaluation_failed');
    }
  });
});

describe('the value of a reading', () => {
  /** Each with a candidate, so that every input asks for a reading. */
  const PUBLISHED = {
    level: [aCeiling(), {}],
    'four-eyes': [fourEyesOf(), {}],
    'change-gate': [changeGate(['sound']), { candidate: 'sound' }],
    'evolution-line': [evolutionLine(['plain']), { candidate: 'plain' }],
    'quorum-publication': [quorumPublication(), {}],
  } as const;

  test.each(Object.entries(PUBLISHED))(
    '%s counts no reading whose value its input does not declare',
    (_, [{ kind, config }, memory]) => {
      const opened = start({ kind, config });
      const supervision: Supervision = {
        ...inState(opened, opened.memory.state, memory),
        last_action: { generation: 1, evaluated_at: OPENED, seen: {} },
      };
      const queries = Object.values(
        inputQueries({ kind, supervision, event: tick })
      );
      const readings = queries.map((query, index) => {
        const { subject, name, revision, causation } = query;
        const [{ type, id }] = query.observers;
        const [nature] = query.principal_kind;
        return reading({
          ...{ subject, name, revision, causation },
          recorded_at: at(1),
          observation_id: `obs_${index}`,
          stream_id: `stream_${index}`,
          value: null,
          observer: { type, id, kind: nature, identity: `${type}:${id}` },
        });
      });
      const { record } = run({ kind, supervision, now: at(2), readings });
      expect(queries).toHaveLength(kind.inputs.length);
      expect(
        record.inputs.map(({ name, status }) => {
          return [name, status];
        })
      ).toEqual(
        kind.inputs.map(({ name }) => {
          return [name, 'invalid'];
        })
      );
    }
  );
});
