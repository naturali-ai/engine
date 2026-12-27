import type {
  JsonValue,
  Observation,
  StepResult,
  Supervision,
} from 'src/index';
import type { SupervisionEvent } from 'src/supervision/types';

import { accepted, bind, kindJson } from '../fixtures/kinds';
import {
  at,
  decided,
  reading,
  run,
  sent,
  start,
  withdrawal,
} from '../fixtures/supervision';

const kind = accepted(kindJson('timed-ticket'));

const CONFIG = {
  subject: 'delivery:1',
  roles: {
    requester: bind('ana'),
    sensor: bind('m', 'service'),
    provisioner: bind('p'),
  },
};

const CHECKED = 1000;

const evidence = (
  name: string,
  seconds: number,
  edit: Partial<Observation> = {}
): Observation => {
  return reading({
    stream_id: name,
    subject: 'delivery:1',
    name: `evidence.${name}`,
    revision: `${name}-1`,
    value: {},
    recorded_at: at(seconds),
    ...edit,
  });
};

const permission = (seconds: number, allow: string[], stream_seq = 1) => {
  const value = { target: 'B', allow };
  return evidence('permission', seconds, { value, stream_seq });
};

const checks = (age: number): Observation[] => {
  return [
    evidence('software', CHECKED),
    evidence('manual', CHECKED),
    evidence('operation', CHECKED, { observed_at: at(CHECKED - age) }),
    permission(CHECKED, ['pilot']),
  ];
};

/** What the sources say by the time the ticket is used. */
const CHANGES: Record<
  string,
  (found: { now: number; before: Observation[] }) => Observation[]
> = {
  same: () => {
    return [];
  },
  changed: ({ now, before: [, , { observed_at }] }) => {
    const revision = 'operation-2';
    const edit = { stream_seq: 2, observed_at, revision };
    return [evidence('operation', now, edit)];
  },
  withdrawn: ({ now }) => {
    return [permission(now, [], 2)];
  },
  renewed: ({ now }) => {
    return [evidence('operation', now, { stream_seq: 2 })];
  },
  shorter: ({ now, before: [, , { observed_at }] }) => {
    const valid_until = at(CHECKED + 1);
    const edit = { stream_seq: 2, observed_at, valid_until };
    return [evidence('operation', now, edit)];
  },
  missing: ({ now }) => {
    return [
      evidence('manual', now, { stream_seq: 2, withdrawn_by: withdrawal(3) }),
    ];
  },
};

const take = (args: {
  supervision: Supervision;
  event: SupervisionEvent;
  readings: Observation[];
  seconds: number;
}): StepResult => {
  return run({ kind, now: at(args.seconds), ...args });
};

const check = (readings: Observation[]): StepResult => {
  const supervision = start({ kind, config: CONFIG });
  const event = sent('check', { target: 'B', action: 'pilot' }, 'ana');
  return take({ supervision, event, readings, seconds: CHECKED });
};

const consume = (
  supervision: Supervision,
  readings: Observation[],
  seconds: number
) => {
  const event = sent('use', { ticket: supervision.memory.ticket }, 'ana');
  return take({ supervision, event, readings, seconds });
};

type Case = { age: number; delay: number; mode: string };

const outcomeOf = ({ age, delay, mode }: Case): string => {
  const before = checks(age);
  const { supervision, record } = check(before);
  if (record.decision.status !== 'ELIGIBLE') return 'DENIED_AT_CHECK';
  const now = CHECKED + delay;
  const readings = [...before, ...CHANGES[mode]({ now, before })];
  const { status } = consume(supervision, readings, now).record.decision;
  return status === 'OK' ? 'CONSUMED' : status;
};

const CASES: Case[] = [0, 14, 15, 29, 30, 31].flatMap((age) => {
  return [0, 1, 14, 15, 29, 30].flatMap((delay) => {
    return Object.keys(CHANGES).map((mode) => {
      return { age, delay, mode };
    });
  });
});

/** The operation is good for 30 seconds, from when it was observed. */
const isPermitted = ({ age, delay, mode }: Case): boolean => {
  const isUnchanged = ['same', 'renewed'].includes(mode);
  return (
    age + delay < 30 && (isUnchanged || (mode === 'shorter' && delay === 0))
  );
};

describe('a ticket holds while its evidence does', () => {
  test('permits the 216 cases as their truth table does', () => {
    expect(CASES).toHaveLength(216);
    const wrong = CASES.filter((each) => {
      return (outcomeOf(each) === 'CONSUMED') !== isPermitted(each);
    });
    expect(wrong).toEqual([]);
  });

  test('gives each answer as often as the program they come from', () => {
    const counts: Record<string, number> = {};
    for (const each of CASES) {
      const outcome = outcomeOf(each);
      counts[outcome] = (counts[outcome] ?? 0) + 1;
    }
    expect(counts).toEqual({
      BLOCKED: 24,
      CONSUMED: 30,
      DENIED_AT_CHECK: 72,
      EXPIRED: 64,
      REVIEW: 26,
    });
  });

  test('is good at 10:29 and no longer at 10:30', () => {
    const before = checks(0);
    const { supervision } = check(before);
    const at29 = decided(consume(supervision, before, CHECKED + 29));
    const at30 = decided(consume(supervision, before, CHECKED + 30));
    expect([at29.reason, at30.reason]).toEqual(['consumed', 'ticket_expired']);
  });

  test('is used once, and only the last one', () => {
    const before = checks(0);
    const first = check(before).supervision;
    const event = sent('check', { target: 'B', action: 'pilot' }, 'ana');
    const seconds = CHECKED + 1;
    const { supervision } = take({
      supervision: first,
      event,
      readings: before,
      seconds,
    });
    const using = (from: Supervision, ticket: JsonValue) => {
      const uses = sent('use', { ticket }, 'ana');
      return take({
        supervision: from,
        event: uses,
        readings: before,
        seconds,
      });
    };
    const { ticket } = supervision.memory;
    const used = using(supervision, ticket);
    expect(decided(using(supervision, first.memory.ticket)).reason).toBe(
      'not_this_ticket'
    );
    expect(decided(used).reason).toBe('consumed');
    expect(decided(using(used.supervision, ticket)).reason).toBe(
      'not_this_ticket'
    );
  });
});
