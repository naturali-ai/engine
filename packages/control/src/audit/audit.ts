import { evaluate } from '../expr/evaluate';
import { pathsRead, readsRoot } from '../expr/reads';
import { canonicalJson, type JsonValue } from '../json';
import { CLOSE, isEntitled } from '../kind/authorize';
import { handlerIn } from '../kind/machine';
import type { Kind } from '../kind/types';
import { decisionsAt, dueAt } from '../supervision/decide';
import { orNone } from '../supervision/failure';
import { earliest } from '../supervision/inputs';
import {
  afterRecord,
  recordDigest,
  type Salts,
  type SupervisionRecord,
  versionsOf,
} from '../supervision/record';
import {
  openCommitted,
  openSupervision,
  requireKind,
  step,
} from '../supervision/step';
import type {
  AuditedSupervision,
  Observation,
  Sender,
  Supervision,
} from '../supervision/types';
import { soonAfter } from '../supervision/wake';
import { isCanonicalTime, isTimeout, MAX_SECONDS, requireTimes } from '../time';
import { checkContents, checkCreator, observationsOf } from './contents';
import {
  type AuditEntry,
  type AuditHeader,
  readEntry,
  readHeader,
  readSalt,
  type StoredObservation,
} from './entry';

/** The first thing that does not hold, in the order they are checked. */
type DivergenceReason =
  | 'sequence'
  | 'chain'
  | 'input'
  | 'sender'
  | 'decision'
  | 'memory'
  | 'record'
  | 'head';

export type AuditVerdict = {
  /** Every decision was redone, and gave the same. */
  verified: boolean;
  /** `at` is a generation, and 0 is the opening. */
  diverged: { at: number; reason: DivergenceReason } | null;
  /** The chain holds, and an erased content keeps them from being redone. */
  unverifiable: number[];
};

class Divergence extends Error {
  readonly reason: DivergenceReason;

  constructor(reason: DivergenceReason) {
    super(reason);
    this.reason = reason;
  }
}

/**
 * The supervision after a record, with no `config` where it was erased.
 * `knowsMemory` is false after an erased one.
 */
type Course = {
  kind: Kind;
  supervision: AuditedSupervision;
  knowsMemory: boolean;
};

const openCourse = (document: JsonValue): Course => {
  const { value: header, mismatches } = readHeader(document);
  if (!header) {
    const [{ at, message }] = mismatches;
    throw new RangeError(`the header of the supervision: ${at} ${message}`);
  }
  const { config, config_salt: salt } = header;
  if (config === undefined || salt === undefined) {
    const kind = requireKind(header.kind);
    const supervision = openCommitted({ ...header, kind });
    return { kind, supervision, knowsMemory: false };
  }
  const config_salt = readSalt(salt);
  const opened = openSupervision({ ...header, config, config_salt });
  return { ...opened, knowsMemory: true };
};

/** Whoever is still named has a role for it, where the config is there to say. */
const checkSender = (
  { kind, supervision }: Course,
  type: string,
  principal: Sender | undefined
): void => {
  const { config } = supervision;
  if (config && principal && !isEntitled({ kind, config, type, principal })) {
    throw new Divergence('sender');
  }
};

/** Whether all of the opening is known, and is what the header commits to. */
const checkOpening = (course: Course, header: AuditHeader): boolean => {
  const match = checkCreator(header);
  const { config, config_commitment } = course.supervision;
  if (match === 'differs' || config_commitment !== header.config_commitment) {
    throw new Divergence('input');
  }
  checkSender(course, CLOSE, header.content.creator);
  return match === 'same' && config !== undefined;
};

const checkChain = (course: Course, record: SupervisionRecord): void => {
  const { supervision } = course;
  if (
    supervision.closed ||
    record.evaluated_at < supervision.evaluated_at ||
    record.supervision_id !== supervision.supervision_id ||
    record.generation !== supervision.generation + 1
  ) {
    throw new Divergence('sequence');
  }
  if (
    record.prev !== supervision.head ||
    recordDigest(record) !== record.digest
  ) {
    throw new Divergence('chain');
  }
};

const candidatesOf = (
  record: SupervisionRecord,
  stored: Map<string, StoredObservation>
): Record<string, Observation[]> => {
  return Object.fromEntries(
    record.inputs.map(({ name, candidates }) => {
      const observations = candidates.flatMap((candidate) => {
        const { observation_id, withdrawn_by } = candidate;
        const { body, observer } = stored.get(observation_id) ?? {};
        if (!body || !observer) return [];
        const { withdraws: _, ...said } = body;
        const commits = {
          value_commitment: candidate.commitment,
          observer_commitment: candidate.observer.commitment,
        };
        return [{ ...said, ...commits, withdrawn_by, observer }];
      });
      return [name, observations];
    })
  );
};

/** Of a salt that commits to nothing in this record, and so may be absent. */
const NO_SALT = '0'.repeat(32);

const saltsOf = (salts: AuditEntry['salts']): Salts => {
  return {
    event_id: readSalt(salts.event_id ?? NO_SALT),
    input: readSalt(salts.input ?? NO_SALT),
    principal: readSalt(salts.principal ?? NO_SALT),
    action: readSalt(salts.action ?? NO_SALT),
    memory: readSalt(salts.memory ?? NO_SALT),
  };
};

/** Each part of a record, and what it means that the redone one differs. */
const partsOf = ({
  inputs,
  decision,
  memory_commitment,
  digest,
}: SupervisionRecord): [DivergenceReason, JsonValue][] => {
  const evidence = inputs.map(({ name, candidates }) => {
    return { name, candidates };
  });
  return [
    ['input', evidence],
    ['decision', { inputs, decision }],
    ['memory', memory_commitment],
    ['record', digest],
  ];
};

type Checked = AuditEntry & { stored: Map<string, StoredObservation> };

/** Decides again from the same evidence, by the same function. */
const redo = (course: Course, entry: Checked): Supervision => {
  const { kind, supervision } = course;
  const { config } = supervision;
  const { record, content, salts } = entry;
  const { event_id: id = null, input = null, principal } = content;
  const { type, cause } = record.event;
  if (!principal || !config) throw new Divergence('record');
  const redone = step({
    kind,
    supervision: { ...supervision, config },
    event: { id, type, input, cause, principal },
    candidates: candidatesOf(record, entry.stored),
    seen: record.seen,
    stop: record.stop,
    now: record.evaluated_at,
    salts: saltsOf(salts),
  });
  const found = partsOf(redone.record);
  for (const [index, [reason, part]] of partsOf(record).entries()) {
    if (canonicalJson(found[index][1]) !== canonicalJson(part)) {
      throw new Divergence(reason);
    }
  }
  return redone.supervision;
};

/** What a record has of an input in clear. */
const CLEAR_OF_INPUT = /^inputs\.[^.]+\.(deadline|status)$/;

/** What an iterator binds, of a list whose own paths are read too. */
const OF_ITERATOR = /^item(\.|$)/;

/**
 * The `until` of the row, where all that it reads is in clear: the deadline and
 * status of each input, when the state was entered and the config, if it is
 * there. `undefined` where any of it is not.
 */
const untilToldBy = (
  { kind, supervision }: Course,
  { event, decision, inputs }: SupervisionRecord
): string | null | undefined => {
  const { state_from: state, rule_id } = decision;
  const placed = handlerIn({ kind, state, event: event.type });
  const row = placed?.handler.rows.find(({ id }) => {
    return id === rule_id;
  });
  const { until: expression } = row ?? {};
  if (expression === undefined) return undefined;
  const { config } = supervision;
  const isClear = pathsRead(expression).every((path) => {
    if (OF_ITERATOR.test(path)) return true;
    if (config && path.startsWith('config.')) return true;
    return path === 'memory.entered_at' || CLEAR_OF_INPUT.test(path);
  });
  if (!isClear) return undefined;
  const read = Object.fromEntries(
    inputs.map(({ name, status, deadline }) => {
      return [name, { status, deadline }];
    })
  );
  const { entered_at } = supervision.memory;
  const memory = { entered_at };
  const scope = { inputs: read, memory, ...(config && { config }) };
  const until = orNone(() => {
    return { value: evaluate({ expression, scope }) };
  });
  const value = until?.value;
  return value === null || isCanonicalTime(value) ? value : undefined;
};

/** How long the state lasts is not known, but that is in whole seconds. */
const isItsEndUnsized = (args: {
  until: string | null | undefined;
  evaluated_at: string;
  end: string;
}): boolean => {
  const { until, evaluated_at, end } = args;
  const lasts = (Date.parse(end) - Date.parse(evaluated_at)) / 1000;
  if (until === undefined) return lasts <= MAX_SECONDS;
  return end === until || (!(until && end > until) && isTimeout(lasts));
};

/** Whether the action may end when the record says. */
const isItsEnd = (
  course: Course,
  record: SupervisionRecord,
  end: string
): boolean => {
  const { kind, supervision } = course;
  const { decision, evaluated_at, generation } = record;
  const { state_to: state } = decision;
  const { config } = supervision;
  const until = untilToldBy(course, record);
  const { after = null } = kind.machine.states[state].timeout ?? {};
  if (!config && readsRoot({ expression: after, roots: ['config'] })) {
    return isItsEndUnsized({ until, evaluated_at, end });
  }
  const memory = { state, entered_at: evaluated_at, open_action: generation };
  const due = dueAt({ kind, config: config ?? {}, memory });
  if (until !== undefined) return end === earliest([until, due]);
  return due !== null && end <= due;
};

/** Whether the clear text of a record tells of its action as the kind does. */
const tellsOfAction = (course: Course, record: SupervisionRecord): boolean => {
  const { effect, action_commitment, action_until } = record.decision;
  if (effect !== 'acts') {
    return action_commitment === null && action_until === null;
  }
  if (action_commitment === null || action_until === null) return false;
  return isItsEnd(course, record, action_until);
};

/**
 * What the clear text of a record says that the supervision and the kind deny.
 */
const isImpossible = (course: Course, entry: AuditEntry): boolean => {
  const { kind, supervision } = course;
  const { event, versions, decision, stop, evaluated_at } = entry.record;
  const { state_from: state, state_to, meaning, wake_at } = decision;
  const { status, reason, rule_id, effect } = decision;
  const said = canonicalJson({ status, reason, rule_id, effect, state_to });
  const isStopped = stop !== null;
  const { memory } = entry.content;
  return (
    canonicalJson(versions) !== canonicalJson(versionsOf(kind, supervision)) ||
    state !== supervision.memory.state ||
    !decisionsAt({ kind, state, event: event.type, isStopped }).some((may) => {
      return canonicalJson(may) === said;
    }) ||
    meaning !== kind.machine.states[state_to].meaning ||
    !tellsOfAction(course, entry.record) ||
    (wake_at !== null &&
      (event.type === CLOSE || wake_at < soonAfter(evaluated_at))) ||
    (memory !== undefined && memory.state !== state_to)
  );
};

/**
 * The supervision after a record that cannot be redone, as the chain has it.
 */
const follow = (
  course: Course,
  entry: Checked,
  isTold: boolean
): AuditedSupervision => {
  const { supervision } = course;
  const { record, content } = entry;
  const { action_until, wake_at, state_to: state } = record.decision;
  requireTimes([record.evaluated_at, action_until, wake_at]);
  if (isImpossible(course, entry)) throw new Divergence('record');
  // When a state was entered is in the clear of the record that entered it.
  const { entered_at: since, state: from } = supervision.memory;
  const entered_at = state === from ? since : record.evaluated_at;
  // A memory that nothing commits to may say anything.
  const told = { ...supervision.memory, state, entered_at };
  const memory = (isTold && content.memory) || told;
  return afterRecord({ supervision, record, memory });
};

const advance = (
  course: Course,
  document: JsonValue
): { course: Course; isRedone: boolean } => {
  const { value: entry } = readEntry(document);
  if (!entry) throw new Divergence('record');
  const { record } = entry;
  checkChain(course, record);
  const stored = observationsOf(entry);
  if (!stored) throw new Divergence('record');
  const { evidence, memory } = checkContents(entry, stored);
  if (evidence === 'differs') throw new Divergence('input');
  if (memory === 'differs') throw new Divergence('memory');
  checkSender(course, record.event.type, entry.content.principal);
  const isRedone =
    course.supervision.config !== undefined &&
    course.knowsMemory &&
    evidence === 'same' &&
    entry.salts.memory !== undefined;
  const checked = { ...entry, stored };
  const supervision = isRedone
    ? redo(course, checked)
    : follow(course, checked, memory === 'same');
  return {
    course: {
      ...course,
      supervision,
      knowsMemory: isRedone || memory === 'same',
    },
    isRedone,
  };
};

/**
 * Redoes the history of a supervision, one record at a time, from what the host
 * exported. What is absent leaves its generation unverifiable, and what is
 * there and does not match is a divergence, where the audit ends. It throws for
 * a header that is no supervision, and trusts nobody else: a record that breaks
 * it is one the core did not write.
 */
export const audit = async (args: {
  header: AuditHeader;
  entries: AsyncIterable<JsonValue> | Iterable<JsonValue>;
}): Promise<AuditVerdict> => {
  const { header, entries } = args;
  const unverifiable: number[] = [];
  const foundAt = (at: number, error: unknown): AuditVerdict => {
    const reason = error instanceof Divergence ? error.reason : 'record';
    return { verified: false, diverged: { at, reason }, unverifiable };
  };
  let course = openCourse(header);
  try {
    if (!checkOpening(course, header)) unverifiable.push(0);
  } catch (error) {
    return foundAt(0, error);
  }
  for await (const entry of entries) {
    const at = course.supervision.generation + 1;
    try {
      if (course.supervision.head === header.head) throw new Divergence('head');
      const next = advance(course, entry);
      course = next.course;
      if (!next.isRedone) unverifiable.push(at);
    } catch (error) {
      return foundAt(at, error);
    }
  }
  const { head, generation } = course.supervision;
  if (head !== header.head)
    return foundAt(generation + 1, new Divergence('head'));
  return {
    verified: unverifiable.length === 0,
    diverged: null,
    unverifiable,
  };
};
