import { type JsonValue, validateKind } from 'src/index';

import { accepted, edit, kindJson, LEVEL_CONFIG } from '../fixtures/kinds';
import { at, decided, level, run, start } from '../fixtures/supervision';

const ROW = '/machine/states/normal/on/tick/rows';

/** The row that orders, of the level kind, with this `until`. */
const orderingUntil = () => {
  const found = kindJson('level') as {
    machine: {
      states: { normal: { on: { tick: { rows: { id: string }[] } } } };
    };
  };
  const rows = found.machine.states.normal.on.tick.rows;
  const index = rows.findIndex(({ id }) => {
    return id === 'reached';
  });
  return { at: `${ROW}/${index}`, index, rows };
};

describe('the until of an action', () => {
  const config = { ...LEVEL_CONFIG, correct_within: 60 };

  const ordered = (args: { until?: JsonValue; valid_until?: string }) => {
    const { at: row } = orderingUntil();
    const kind = accepted(
      args.until === undefined
        ? kindJson('level')
        : edit(kindJson('level'), { set: { [`${row}/until`]: args.until } })
    );
    const reading = { ...level(9, 2), valid_until: args.valid_until ?? null };
    const supervision = start({ kind, config });
    const result = run({
      kind,
      supervision,
      now: at(10),
      readings: [reading],
    });
    return { kind, ...result };
  };

  test('is required of a row that acts, and of no other', () => {
    const { at: row } = orderingUntil();
    const without = edit(kindJson('level'), { remove: [`${row}/until`] });
    expect(validateKind(without).kind).toBeNull();
    const idle = `${ROW}/${1 - orderingUntil().index}/until`;
    const extra = edit(kindJson('level'), { set: { [idle]: null } });
    expect(validateKind(extra).kind).toBeNull();
  });

  test('ends the action when what it rests on does, and not the wait', () => {
    const { kind, record, supervision } = ordered({ valid_until: at(20) });
    expect(record.decision.action_until).toBe(at(20));
    const still = run({ kind, supervision, now: at(69) });
    expect(still.record.decision.state_to).toBe('correcting');
    const late = run({ kind, supervision: still.supervision, now: at(70) });
    expect(decided(late).state_to).not.toBe('correcting');
  });

  test.each([
    ['null', null],
    ['later than the deadline', { var: 'inputs.level.deadline' }],
  ])('that is %s leaves the deadline of the state', (_, until) => {
    expect(ordered({ until }).record.decision.action_until).toBe(at(70));
  });

  test('that is already past is what ends the action', () => {
    const past = ordered({ until: at(0) });
    expect(past.record.decision.action_until).toBe(at(0));
  });

  test('that is no time gives no action', () => {
    const { record, action } = ordered({ until: 'soon' });
    expect(action).toBeNull();
    expect(record.decision).toMatchObject({
      status: 'CONTROL_INVALID',
      reason: 'evaluation_failed',
    });
  });
});
