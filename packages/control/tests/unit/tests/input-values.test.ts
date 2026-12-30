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

  const { kind } = validateKind(kindJson('level'));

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
