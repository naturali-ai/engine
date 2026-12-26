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

/** By which way the generation was decided. */
const wayShown = ({ kind }: Golden, { record }: AuditEntry): string[] => {
  const { decision, event } = record;
  const { status, reason, state_from, rule_id } = decision;
  if (['CLOSED', 'CONTROL_INVALID', 'HELD'].includes(status)) {
    return [`${status} ${reason}`];
  }
  const { confirm, timeout, on } = kind.machine.states[state_from];
  const handler = on[event.type] ?? kind.machine.default?.[event.type];
  const settles = handler?.rows.filter(({ settle }) => {
    return settle;
  });
  const isByNoRow = rule_id === null;
  return shownIn({
    action: decision.action_commitment !== null,
    confirm: holds(confirm?.[event.type], rule_id),
    on_missing: isByNoRow && handler?.on_missing?.reason === reason,
    refuse: holds(handler?.refuse, rule_id),
    settle: holds(settles, rule_id),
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
    const { pick, causation, after } = kind.inputs[index];
    if (status !== 'ok') return [`input ${status}`];
    const isMixed = candidates.some(({ withdrawn_by }) => {
      return withdrawn_by !== null;
    });
    return shownIn({
      'input ok': true,
      [`after ${after}`]: after !== 'last_settle' || isSettled,
      [`pick ${pick}`]: true,
      causation,
      'ok beside a withdrawn one': isMixed,
    });
  });
};

describe('the published supervisions', () => {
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
        'after last_action',
        'after last_settle',
        'after supervision_opened',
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
        'action',
        'confirm',
        'on_missing',
        'refuse',
        'settle',
        'timeout',
      ].sort()
    );
  });
});
