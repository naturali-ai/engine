import { commit } from '../digest';
import type { JsonValue } from '../json';
import type { SupervisionRecord } from '../supervision/record';
import type { Committed, Evidence, Sender } from '../supervision/types';
import {
  type AuditEntry,
  type AuditHeader,
  readSalt,
  type StoredObservation,
} from './entry';

type Match = 'differs' | 'erased' | 'same';

/** One that differs is known to; one erased, only not to be known. */
const worstOf = (matches: Match[]): Match => {
  const [worst = 'same'] = (['differs', 'erased'] as const).filter((match) => {
    return matches.includes(match);
  });
  return worst;
};

/** A content against what the record commits to, if to any. */
const matchOf = (args: {
  commitment: string | null;
  value: JsonValue | undefined;
  salt: string | undefined;
}): Match => {
  const { commitment, value, salt } = args;
  if (value === undefined) return 'erased';
  if (commitment === null) return 'same';
  if (salt === undefined) return 'erased';
  const found = commit({ value, salt: readSalt(salt) });
  return found === commitment ? 'same' : 'differs';
};

/** Who somebody is, and the nature that stays in the clear. */
const whoMatches = (
  record: Committed,
  principal: StoredObservation['observer'] | Sender,
  salt: string | undefined
): Match[] => {
  if (!principal) return ['erased'];
  const { kind, ...value } = principal;
  return [
    matchOf({ commitment: record.commitment, value, salt }),
    kind === record.kind ? 'same' : 'differs',
  ];
};

/** Of an id or an action: it is null where the record commits to none. */
const noneMatches = (commitment: string | null, value: unknown): Match => {
  const isNone = commitment === null;
  return value === undefined || isNone === (value === null)
    ? 'same'
    : 'differs';
};

/** A content of the entry, by the name that its salt has too. */
const contentMatches = (
  { content, salts }: AuditEntry,
  name: 'action' | 'event_id' | 'input' | 'memory',
  commitment: string | null
): Match => {
  return matchOf({ commitment, value: content[name], salt: salts[name] });
};

const eventMatches = (entry: AuditEntry): Match[] => {
  const { record, content, salts } = entry;
  const { event, decision } = record;
  return [
    noneMatches(event.id_commitment, content.event_id),
    noneMatches(decision.action_commitment, content.action),
    contentMatches(entry, 'event_id', event.id_commitment),
    contentMatches(entry, 'input', event.input_commitment),
    contentMatches(entry, 'action', decision.action_commitment),
    ...whoMatches(record.principal, content.principal, salts.principal),
  ];
};

type Candidate = SupervisionRecord['inputs'][number]['candidates'][number];

type Stored = Map<string, StoredObservation>;

/** An observation against what the record names of it, and what it withdraws. */
const evidenceMatches = (
  named: Evidence,
  stored: Stored,
  withdraws: string | null
): Match[] => {
  const { observation_id, stream_seq, commitment } = named;
  const { body, salt, observer, observer_salt } =
    stored.get(observation_id) ?? {};
  const who = whoMatches(named.observer, observer, observer_salt);
  if (!body) return ['erased', ...who];
  const isNamed =
    body.observation_id === observation_id &&
    body.stream_seq === stream_seq &&
    body.withdraws === withdraws;
  return [
    matchOf({ commitment, value: body, salt }),
    isNamed ? 'same' : 'differs',
    ...who,
  ];
};

/** Only who made a reading takes it back, in the stream that is theirs. */
const isOfOneStream = (
  one: StoredObservation | undefined,
  other: StoredObservation | undefined
): boolean => {
  const isApart =
    (one?.body && other?.body && one.body.stream_id !== other.body.stream_id) ||
    (one?.observer &&
      other?.observer &&
      one.observer.identity !== other.observer.identity);
  return !isApart;
};

const candidateMatches = (candidate: Candidate, stored: Stored): Match[] => {
  const { observation_id: id, redacted, withdrawn_by } = candidate;
  if (redacted && stored.get(id)?.body) return ['differs'];
  const matches = evidenceMatches(candidate, stored, null);
  if (!withdrawn_by) return matches;
  const withdrawal = stored.get(withdrawn_by.observation_id);
  return [
    ...matches,
    ...evidenceMatches(withdrawn_by, stored, id),
    isOfOneStream(stored.get(id), withdrawal) ? 'same' : 'differs',
  ];
};

/**
 * What the host kept of each observation the record names, once each: what is
 * checked here is what is read later. `null` if it is another set.
 */
export const observationsOf = ({
  record,
  observations,
}: AuditEntry): Stored | null => {
  const named = new Set(
    record.inputs.flatMap(({ candidates }) => {
      return candidates.flatMap(({ observation_id, withdrawn_by }) => {
        return [
          observation_id,
          ...(withdrawn_by ? [withdrawn_by.observation_id] : []),
        ];
      });
    })
  );
  const stored: Stored = new Map();
  for (const observation of observations) {
    const { observation_id: id } = observation;
    if (!named.has(id) || stored.has(id)) return null;
    stored.set(id, observation);
  }
  return stored;
};

/** Whether what the host kept is what the decision was made of. */
export const checkContents = (
  entry: AuditEntry,
  stored: Stored
): { evidence: Match; memory: Match } => {
  const { record } = entry;
  const matches = [
    ...eventMatches(entry),
    ...record.inputs.flatMap(({ candidates }) => {
      return candidates.flatMap((candidate) => {
        return candidateMatches(candidate, stored);
      });
    }),
  ];
  const memory = contentMatches(entry, 'memory', record.memory_commitment);
  return { evidence: worstOf(matches), memory };
};

/** Whether who the header says opened it is who the genesis commits to. */
export const checkCreator = ({
  creator,
  content,
  salts,
}: AuditHeader): Match => {
  return worstOf(whoMatches(creator, content.creator, salts.creator));
};
