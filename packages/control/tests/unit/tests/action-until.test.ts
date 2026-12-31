import {
  audit,
  type AuditEntry,
  type AuditHeader,
  type JsonValue,
  validateKind,
} from 'src/index';

import { erasures, historyOf, rechain } from '../fixtures/history';
import { accepted, edit, kindJson, LEVEL_CONFIG } from '../fixtures/kinds';
import {
  at,
  decided,
  fourEyes,
  level,
  run,
  sent,
  start,
} from '../fixtures/supervision';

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

describe('the audit of an until', () => {
  const rows = '/machine/states/normal/on/tick/rows';

  test.each<[string, JsonValue]>([
    ['when a reading was observed', { var: 'inputs.level.observed_at' }],
    [
      'a time counted from it',
      { time_add: [{ var: 'inputs.level.observed_at' }, 30] },
    ],
  ])('accuses no honest history whose until is %s', async (_, until) => {
    const { at: row } = orderingUntil();
    expect(row.startsWith(rows)).toBe(true);
    const kind = accepted(
      edit(kindJson('level'), { set: { [`${row}/until`]: until } })
    );
    const history = historyOf({
      kind,
      config: LEVEL_CONFIG,
      moves: [{ now: at(10), readings: [level(9, 2)] }],
    });
    for (const erased of erasures(history)) {
      expect((await audit(erased)).diverged).toBeNull();
    }
  });

  test('knows an end that goes over a list of what is in clear', async () => {
    const statuses = [{ var: 'inputs.level.status' }];
    const isOk = { '==': [{ var: 'item' }, 'ok'] };
    const until: JsonValue = {
      if: [
        { '>': [{ len: [{ filter: [statuses, isOk] }] }, 0] },
        { var: 'inputs.level.deadline' },
        null,
      ],
    };
    const { at: row } = orderingUntil();
    const kind = accepted(
      edit(kindJson('level'), { set: { [`${row}/until`]: until } })
    );
    const { header, entries } = historyOf({
      kind,
      config: { ...LEVEL_CONFIG, fresh_for: 60 },
      moves: [{ now: at(10), readings: [level(9, 2)] }],
    });
    delete entries[0].content.principal;
    delete entries[0].salts.principal;
    entries[0].record.decision.action_until = at(11);
    rechain(entries, header);
    expect((await audit({ header, entries })).diverged).toEqual({
      at: 1,
      reason: 'record',
    });
  });

  test('knows the end of a proposal with who approved it erased', async () => {
    const roles = (id: string) => {
      return [{ type: 'user', id }];
    };
    const history = historyOf({
      kind: fourEyes,
      config: {
        subject: 'repo:1',
        n: 1,
        ttl: 60,
        confirm_within: 600,
        roles: {
          proposer: roles('a'),
          approver: roles('b'),
          executor: roles('x'),
          meter: [{ type: 'service', id: 'm' }],
          provisioner: roles('p'),
        },
      },
      moves: [
        { now: at(1), event: sent('propose', { change: 'c' }, 'a') },
        { now: at(2), event: sent('approve', { proposal: 1 }, 'b') },
      ],
    });
    const forged = (header: AuditHeader, entries: AuditEntry[]) => {
      delete entries[1].content.principal;
      delete entries[1].salts.principal;
      return audit({ header, entries });
    };
    const honest = structuredClone(history);
    expect((await forged(honest.header, honest.entries)).diverged).toBeNull();
    expect(history.entries[1].record.decision.action_until).toBe(at(61));
    history.entries[1].record.decision.action_until = at(3);
    rechain(history.entries, history.header);
    expect((await forged(history.header, history.entries)).diverged).toEqual({
      at: 2,
      reason: 'record',
    });
  });

  test('takes what the records tell over a memory with no salt', async () => {
    const { at: row } = orderingUntil();
    const until = { time_add: [{ var: 'memory.entered_at' }, 20] };
    const kind = accepted(
      edit(kindJson('level'), { set: { [`${row}/until`]: until } })
    );
    const history = historyOf({
      kind,
      config: LEVEL_CONFIG,
      moves: [
        { now: at(10), readings: [level(1, 100)] },
        { now: at(12), readings: [level(9, 2, 2)] },
      ],
    });
    const [first, second] = history.entries;
    delete first.salts.memory;
    const honest = structuredClone(history);
    expect((await audit(honest)).diverged).toBeNull();
    (first.content.memory as { entered_at: string }).entered_at = at(5);
    second.record.decision.action_until = at(25);
    rechain(history.entries, history.header);
    expect((await audit(history)).diverged).toEqual({
      at: 2,
      reason: 'record',
    });
  });
});
