import fs from 'node:fs';
import path from 'node:path';

import { auditFile } from 'cli/auditFile';
import type { AuditEntry, AuditHeader, Kind } from 'src/index';

import { accepted } from '../fixtures/kinds';

const DIR = path.join(__dirname, '../../../conformance/supervisions');

const FILES = fs.readdirSync(DIR).sort();

type Golden = { kind: Kind; entries: AuditEntry[] };

const read = (file: string): Golden => {
  const lines = fs.readFileSync(path.join(DIR, file), 'utf-8').trimEnd();
  const [header, ...entries] = lines.split('\n').map((line) => {
    return JSON.parse(line);
  });
  const { kind }: AuditHeader = header;
  return { kind: accepted(kind), entries };
};

/** The names of what is so. */
const shownIn = (facts: Record<string, boolean | undefined>): string[] => {
  return Object.keys(facts).filter((name) => {
    return facts[name];
  });
};

/** What a rule has to tell apart in the readings an entry names. */
const readingsShown = ({ record, observations }: AuditEntry): string[] => {
  const { evaluated_at: now } = record;
  return observations.flatMap(({ body }) => {
    if (!body) return [];
    const { observed_at, recorded_at, valid_until } = body;
    return shownIn({
      'observed in the future': observed_at > now,
      'recorded in the future': recorded_at > now && observed_at <= now,
      'a reading that says its end': valid_until !== null,
    });
  });
};

const holds = (rows: { id: string }[] | undefined, rule: string | null) => {
  return rows?.some(({ id }) => {
    return id === rule;
  });
};

const handlerOf = ({ kind }: Golden, { record }: AuditEntry) => {
  const { state_from } = record.decision;
  const { type } = record.event;
  const { on } = kind.machine.states[state_from];
  return on[type] ?? kind.machine.default?.[type];
};

/** What stopped it, and what a failure had beside it. */
const failureShown = (golden: Golden, entry: AuditEntry): string[] => {
  const { decision, inputs } = entry.record;
  const { status, reason, rule_id, wake_at } = decision;
  const failed = handlerOf(golden, entry)?.rows.find(({ id }) => {
    return status === 'CONTROL_INVALID' && id === rule_id;
  });
  return [
    `${status} ${reason}`,
    ...shownIn({
      'a failure beside a reading that ends':
        failed &&
        inputs.some((input) => {
          return input.status === 'ok' && input.deadline === wake_at;
        }),
      'a failure of two entries at once':
        Object.keys(failed?.set ?? {}).length > 1,
    }),
  ];
};

/** By which way the generation was decided. */
const wayShown = (golden: Golden, entry: AuditEntry): string[] => {
  const { decision, event } = entry.record;
  const { status, reason, state_from, rule_id } = decision;
  if (['CLOSED', 'CONTROL_INVALID', 'HELD'].includes(status)) {
    return failureShown(golden, entry);
  }
  const { kind } = golden;
  const { confirm, timeout } = kind.machine.states[state_from];
  const handler = handlerOf(golden, entry);
  const isByNoRow = rule_id === null;
  const isConfirmed = holds(confirm, rule_id);
  return shownIn({
    action: decision.action_commitment !== null,
    confirm: isConfirmed,
    'confirm at the event of a person':
      isConfirmed && kind.events[event.type].class !== 'clock',
    on_missing: isByNoRow && handler?.on_missing?.reason === reason,
    settle: decision.effect === 'settles',
    timeout: isByNoRow && timeout?.reason === reason,
  });
};

/** The status of each input and, of those that are ok, what they ask for. */
const inputsShown = (golden: Golden, { record }: AuditEntry): string[] => {
  const { kind, entries } = golden;
  const isSettled = entries.slice(0, record.generation - 1).some((entry) => {
    return wayShown(golden, entry).includes('settle');
  });
  return record.inputs.flatMap(({ status, candidates }, index) => {
    const { pick, causation, since } = kind.inputs[index];
    if (status !== 'ok') return [`input ${status}`];
    const isMixed = candidates.some(({ withdrawn_by }) => {
      return withdrawn_by !== null;
    });
    return shownIn({
      'input ok': true,
      [`since ${since}`]: since !== 'last_settle' || isSettled,
      [`pick ${pick}`]: true,
      causation,
      'ok beside a withdrawn one': isMixed,
    });
  });
};

/** What no host could have kept: each observation is one, and never changes. */
const changedIn = ({ entries }: Golden): string[] => {
  const known = new Map<string, string>();
  return entries.flatMap(({ record, observations }) => {
    const named = record.inputs.flatMap(({ candidates }) => {
      return candidates.flatMap(
        ({ withdrawn_by, redacted: _, ...candidate }) => {
          return withdrawn_by ? [candidate, withdrawn_by] : [candidate];
        }
      );
    });
    return [...observations, ...named].flatMap((held) => {
      const { observation_id: id } = held;
      const key = `${id} ${'body' in held ? 'stored' : 'named'}`;
      const text = JSON.stringify(held);
      const first = known.get(key) ?? text;
      known.set(key, first);
      return first === text ? [] : [`${record.generation}: ${id} changes`];
    });
  });
};

/** A withdrawal is an observation too, and comes after what it takes back. */
const unseenIn = ({ entries }: Golden): string[] => {
  const last = new Map<string, number>();
  return entries.flatMap(({ record, observations }) => {
    const { seen, generation } = record;
    const back = Object.entries(seen).flatMap(([stream, seq]) => {
      const isBack = seq < (last.get(stream) ?? 0);
      last.set(stream, seq);
      return isBack ? [`${generation}: ${stream} goes back`] : [];
    });
    const candidates = record.inputs.flatMap((input) => {
      return input.candidates;
    });
    const unseen = candidates.flatMap((candidate) => {
      const { observation_id: id, stream_seq, withdrawn_by } = candidate;
      const { body } =
        observations.find((stored) => {
          return stored.observation_id === id;
        }) ?? {};
      const least = withdrawn_by?.stream_seq ?? stream_seq;
      const isSeen = body && seen[body.stream_id] >= least;
      return isSeen ? [] : [`${generation}: ${id} is not seen`];
    });
    return [...back, ...unseen];
  });
};

describe('the published supervisions', () => {
  test.each(FILES)('%s is one that a host could write', (file) => {
    const golden = read(file);
    expect([...changedIn(golden), ...unseenIn(golden)]).toEqual([]);
  });

  test.each(FILES)('%s is redone whole', async (file) => {
    const { entries } = read(file);
    expect(await auditFile(path.join(DIR, file))).toEqual({
      code: 0,
      output: `verified: ${entries.length} generations`,
    });
  });

  // `redacted` is not here: an erased reading leaves its generation unredone.
  test('show each way that evidence and decisions go', () => {
    const shown = FILES.map(read).flatMap((golden) => {
      return golden.entries.flatMap((entry) => {
        return [
          ...readingsShown(entry),
          ...inputsShown(golden, entry),
          ...wayShown(golden, entry),
          `meaning ${entry.record.decision.meaning}`,
          `effect ${entry.record.decision.effect}`,
        ];
      });
    });
    expect([...new Set(shown)].sort()).toEqual(
      [
        'input expired',
        'input missing',
        'input ok',
        'input unreadable',
        'input withdrawn',
        'since last_action',
        'since last_settle',
        'since supervision_opened',
        'pick all',
        'pick latest',
        'causation',
        'ok beside a withdrawn one',
        'a reading that says its end',
        'observed in the future',
        'recorded in the future',
        'CLOSED closed',
        'CONTROL_INVALID action_too_large',
        'CONTROL_INVALID candidates_exceeded',
        'CONTROL_INVALID evaluation_failed',
        'CONTROL_INVALID memory_invalid',
        'CONTROL_INVALID memory_too_large',
        'HELD stopped',
        'a failure beside a reading that ends',
        'a failure of two entries at once',
        'meaning answers',
        'meaning calls',
        'meaning waits',
        'effect acts',
        'effect confirms',
        'effect keeps',
        'effect settles',
        'action',
        'confirm',
        'confirm at the event of a person',
        'on_missing',
        'settle',
        'timeout',
      ].sort()
    );
  });
});
