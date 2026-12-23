import { digest } from '../digest';
import { canonicalJson, isJsonObject, type JsonValue } from '../json';
import { authorize, CLOSE } from '../kind/authorize';
import { validateConfig } from '../kind/config';
import { handlerIn, own } from '../kind/machine';
import type { Kind } from '../kind/types';
import { validateKind } from '../kind/validate';
import {
  type LineRecord,
  recordDigest,
  type Salts,
  versionsOf,
} from '../line/record';
import { openLine, step } from '../line/step';
import type { Line, Observation } from '../line/types';
import { requireTimes } from '../time';
import { checkContents, observationsOf } from './contents';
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

/** The line after a record. `knowsMemory` is false after an erased one. */
type Course = {
  kind: Kind;
  line: Line;
  knowsMemory: boolean;
  isClosed: boolean;
};

const openCourse = (document: JsonValue): Course => {
  const { value: header, mismatches } = readHeader(document);
  if (!header) {
    const [{ at, message }] = mismatches;
    throw new RangeError(`the header of the line: ${at} ${message}`);
  }
  const { kind, problems } = validateKind(header.kind);
  if (!kind) throw new RangeError(`the kind: ${problems[0].message}`);
  const { config } = header;
  const start = validateConfig({ kind, config });
  if (!start.memory || !isJsonObject(config)) {
    throw new RangeError(`the config: ${start.problems[0]?.message}`);
  }
  const line = openLine({
    line_id: header.line_id,
    kind,
    kind_digest: digest(kind),
    config,
    config_salt: readSalt(header.config_salt),
    memory: start.memory,
    created_at: header.created_at,
  });
  return { kind, line, knowsMemory: true, isClosed: false };
};

const checkChain = (course: Course, record: LineRecord): void => {
  const { line, isClosed } = course;
  if (
    isClosed ||
    record.line_id !== line.line_id ||
    record.generation !== line.generation + 1
  ) {
    throw new Divergence('sequence');
  }
  if (record.prev !== line.head || recordDigest(record) !== record.digest) {
    throw new Divergence('chain');
  }
};

const candidatesOf = (
  record: LineRecord,
  stored: Map<string, StoredObservation>
): Record<string, Observation[]> => {
  return Object.fromEntries(
    record.inputs.map(({ name, candidates }) => {
      const observations = candidates.flatMap((candidate) => {
        const { observation_id, value_commit, withdrawn_by } = candidate;
        const { body, observer } = stored.get(observation_id) ?? {};
        if (!body || !observer) return [];
        const { commit: observer_commit } = candidate.observer;
        const commits = { value_commit, observer_commit };
        const since = { withdrawn_by, redacted: false };
        return [{ ...body, ...commits, ...since, observer }];
      });
      return [name, observations];
    })
  );
};

const saltsOf = (salts: AuditEntry['salts']): Salts => {
  // A salt that commits to nothing in this record may be absent.
  const read = (salt: string | undefined) => {
    return salt === undefined ? new Uint8Array(16) : readSalt(salt);
  };
  return {
    event_id: read(salts.event_id),
    request: read(salts.request),
    input: read(salts.input),
    principal: read(salts.principal),
    action: read(salts.action),
    memory: read(salts.memory),
  };
};

/** Each part of a record, and what it means that the redone one differs. */
const PARTS: [DivergenceReason, (record: LineRecord) => JsonValue][] = [
  [
    'input',
    ({ inputs }) => {
      return inputs.map(({ name, candidates }) => {
        return { name, candidates };
      });
    },
  ],
  [
    'decision',
    ({ inputs, decision }) => {
      return { inputs, decision };
    },
  ],
  [
    'memory',
    ({ memory_commit }) => {
      return memory_commit;
    },
  ],
  [
    'record',
    (record) => {
      return record;
    },
  ],
];

type Checked = AuditEntry & { stored: Map<string, StoredObservation> };

/** Decides again from the same evidence, by the same function. */
const redo = (course: Course, entry: Checked): Line => {
  const { kind, line } = course;
  const { record, content, salts } = entry;
  const { event_id: id = null, input = null, principal } = content;
  const { type, cause } = record.event;
  if (!principal) throw new Divergence('record');
  if (
    own(kind.events, type)?.class !== 'clock' &&
    authorize({ kind, config: line.config, type, principal }) !== 'allowed'
  ) {
    throw new Divergence('sender');
  }
  const redone = step({
    kind,
    line,
    event: { id, type, input, cause, principal },
    candidates: candidatesOf(record, entry.stored),
    seen: record.seen,
    stop: record.stop,
    now: record.evaluated_at,
    salts: saltsOf(salts),
  });
  for (const [reason, partOf] of PARTS) {
    if (
      canonicalJson(partOf(redone.record)) !== canonicalJson(partOf(record))
    ) {
      throw new Divergence(reason);
    }
  }
  return redone.line;
};

/** What the clear text of a record says that the line and the kind deny. */
const isImpossible = (course: Course, entry: AuditEntry): boolean => {
  const { kind, line, knowsMemory } = course;
  const { event, versions, decision } = entry.record;
  const { state_from, state_to } = decision;
  const { memory } = entry.content;
  return (
    canonicalJson(versions) !== canonicalJson(versionsOf(kind, line)) ||
    !own(kind.machine.states, state_from) ||
    !own(kind.machine.states, state_to) ||
    (event.type !== CLOSE && !own(kind.events, event.type)) ||
    (knowsMemory && state_from !== line.memory.state) ||
    (memory !== undefined && memory.state !== state_to)
  );
};

/** The line after a record that cannot be redone, as the chain has it. */
const follow = (course: Course, entry: Checked): Line => {
  const { kind, line } = course;
  const { record, content } = entry;
  const { generation, evaluated_at, seen, decision, event } = record;
  requireTimes([evaluated_at]);
  if (isImpossible(course, entry)) throw new Divergence('record');
  const { state_from: state, rule_id, status } = decision;
  const placed = handlerIn({ kind, state, event: event.type });
  const row = placed?.handler.rows.find(({ id }) => {
    return id === rule_id;
  });
  const anchor = { generation, evaluated_at, seen };
  // A row that failed keeps its id, under another status.
  const isSettled = row?.settle && row.status === status;
  return {
    ...line,
    generation,
    head: record.digest,
    memory: content.memory ?? line.memory,
    last_action: decision.action_commit === null ? line.last_action : anchor,
    last_settle: isSettled ? anchor : line.last_settle,
  };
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
  const isRedone =
    course.knowsMemory &&
    evidence === 'same' &&
    entry.salts.memory !== undefined;
  const line = (isRedone ? redo : follow)(course, { ...entry, stored });
  return {
    course: {
      ...course,
      line,
      knowsMemory: isRedone || memory === 'same',
      isClosed: record.decision.status === 'CLOSED',
    },
    isRedone,
  };
};

/**
 * Redoes the history of a line, one record at a time, from what the host
 * exported. What is absent leaves its generation unverifiable, and what is there
 * and does not match is a divergence, where the audit ends. It throws for a
 * header that is no line, and trusts nobody else: a record that breaks it is
 * one the core did not write.
 */
export const audit = async (args: {
  header: AuditHeader;
  entries: AsyncIterable<JsonValue> | Iterable<JsonValue>;
}): Promise<AuditVerdict> => {
  const { header, entries } = args;
  const unverifiable: number[] = [];
  const divergedAt = (at: number, reason: DivergenceReason): AuditVerdict => {
    return { verified: false, diverged: { at, reason }, unverifiable };
  };
  let course = openCourse(header);
  for await (const entry of entries) {
    const at = course.line.generation + 1;
    if (course.line.head === header.head) return divergedAt(at, 'head');
    try {
      const next = advance(course, entry);
      course = next.course;
      if (!next.isRedone) unverifiable.push(at);
    } catch (error) {
      const isKnown = error instanceof Divergence;
      return divergedAt(at, isKnown ? error.reason : 'record');
    }
  }
  const { head, generation } = course.line;
  if (head !== header.head) return divergedAt(generation + 1, 'head');
  return {
    verified: unverifiable.length === 0,
    diverged: null,
    unverifiable,
  };
};
