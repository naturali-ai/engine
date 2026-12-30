import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { type JsonValue, validateKind } from 'src/index';
import { compileSchema } from 'src/schema';

import { change, kindJson, LEVEL_CONFIG } from '../fixtures/kinds';
import {
  at,
  decided,
  inState,
  level,
  reading,
  run,
  start,
} from '../fixtures/supervision';

const KINDS = readdirSync(join(__dirname, '../../../conformance/kinds')).map(
  (file) => {
    return file.replace('.json', '');
  }
);

const inputs = KINDS.flatMap((name) => {
  const { kind } = validateKind(kindJson(name));
  return (kind?.inputs ?? []).map((input) => {
    return [name, input.name, input.value] as const;
  });
});

describe('the value of an input', () => {
  test.each(inputs)('of %s, %s, is never a text', (_, __, value) => {
    expect(compileSchema(value)('wrong').mismatches).not.toEqual([]);
  });

  test('is declared by every input', () => {
    const { problems } = validateKind(
      change({ kind: 'level', remove: ['/inputs/0/value'] })
    );
    expect(problems).toMatchObject([{ code: 'bad_format' }]);
  });

  test('has only the paths it declares', () => {
    const { problems } = validateKind(
      change({
        kind: 'level',
        set: {
          '/machine/states/normal/on/tick/rows/0/when': {
            is_null: [{ var: 'inputs.level.value.levle' }],
          },
        },
      })
    );
    expect(problems).toMatchObject([{ code: 'bad_path' }]);
  });

  const valueOf = (name: string, input: string) => {
    const found = inputs.find((other) => {
      return other[0] === name && other[1] === input;
    });
    return compileSchema(found?.[2] ?? {});
  };

  test.each<[string, string, JsonValue]>([
    ['quorum-publication', 'sources', { text: 'a', pad: 'x' }],
    ['quorum-publication', 'sources', { text: 'a'.repeat(2049) }],
    ['evolution-line', 'report', { passed: [], failed: [] }],
    ['change-gate', 'base', { score: 1, violations: Array(257).fill('v') }],
    [
      'evolution-line',
      'report',
      { passed: Array(257).fill('a'), failed: [], promote: [] },
    ],
  ])('of %s, %s, admits nothing a rule cannot take', (name, input, value) => {
    expect(valueOf(name, input)(value).mismatches).not.toEqual([]);
  });

  const { kind } = validateKind(kindJson('level'));

  test('that is invalid in a list wakes the supervision when it expires', () => {
    const quorum = validateKind(kindJson('quorum-publication')).kind;
    if (!quorum) throw new Error('the kind was refused');
    const bind = (id: string, type = 'user') => {
      return [{ type, id }];
    };
    const config = {
      subject: 'fact:1',
      origins: [
        {
          observer: {
            type: 'service',
            id: 's1',
            kind: 'service',
            identity: 'svc:s1',
          },
          origin: 'o1',
        },
      ],
      minimum: 2,
      limit: 1,
      evidence_within: 1000,
      publish_within: 1000,
      roles: {
        author: bind('a'),
        reviewer: bind('r'),
        source: [...bind('s1', 'service'), ...bind('s2', 'service')],
        reader: bind('m', 'service'),
        publisher: bind('x', 'agent'),
        provisioner: bind('p'),
      },
    };
    const { record } = run({
      kind: quorum,
      supervision: start({ kind: quorum, config }),
      readings: [
        reading({
          recorded_at: at(1),
          subject: config.subject,
          name: 'fact.value',
          value: { nope: 1 },
          valid_until: at(100),
          observation_id: 'obs_2',
          observer: {
            type: 'service',
            id: 's1',
            kind: 'service',
            identity: 'svc:s1',
          },
        }),
        // Read first, so the input is `expired` while an invalid one lasts.
        reading({
          recorded_at: at(1),
          subject: config.subject,
          name: 'fact.value',
          value: { text: 'a' },
          valid_until: at(2),
          observation_id: 'obs_1',
          stream_id: 'stream_2',
          observer: {
            type: 'service',
            id: 's2',
            kind: 'service',
            identity: 'svc:s2',
          },
        }),
      ],
      now: at(2),
    });
    expect(record.inputs[0]).toMatchObject({ status: 'expired' });
    expect(record.decision.wake_at).toBe(at(100));
  });

  test('that is invalid wakes the supervision when it expires', () => {
    if (!kind) throw new Error('the kind was refused');
    const config = { ...LEVEL_CONFIG, fresh_for: 100 };
    const { record } = run({
      kind,
      supervision: inState(start({ kind, config }), 'blind'),
      readings: [{ ...level(10, 2), value: null }],
      now: at(11),
    });
    expect(record.inputs[0]).toMatchObject({ status: 'invalid' });
    expect(record.decision.wake_at).toBe(record.inputs[0].deadline);
  });

  test.each<[string, JsonValue]>([
    ['null', null],
    ['a text', 'high'],
    ['an empty object', {}],
  ])(
    'that is %s never holds a level, and calls a person when it lasts',
    (_, value) => {
      if (!kind) throw new Error('the kind was refused');
      const bad = (seconds: number, seq: number) => {
        return { ...level(seconds, 2, seq), value };
      };
      const holding = inState(start({ kind, config: LEVEL_CONFIG }), 'holding');
      const blind = run({
        kind,
        supervision: holding,
        readings: [bad(10, 1)],
        now: at(11),
      });
      expect(decided(blind)).toMatchObject({ state_to: 'blind' });
      expect(blind.record.inputs).toMatchObject([{ status: 'invalid' }]);
      const silent = run({
        kind,
        supervision: blind.supervision,
        readings: [bad(700, 2)],
        now: at(700),
      });
      expect(decided(silent)).toMatchObject({ reason: 'meter_silent' });
      const resumed = run({
        kind,
        supervision: blind.supervision,
        readings: [level(20, 2, 3)],
        now: at(21),
      });
      expect(decided(resumed)).toMatchObject({ reason: 'limit_reached' });
    }
  );
});
