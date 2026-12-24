import { commit } from '../digest';
import type { JsonValue } from '../json';
import type { ObservationBody } from '../supervision/commitments';
import type { SupervisionRecord } from '../supervision/record';
import { type AuditEntry, readSalt, type StoredObservation } from './entry';

type Match = 'differs' | 'erased' | 'same';

/** A content against what the record commits to. */
const matchOf = (args: {
  commitment: string;
  value: JsonValue | undefined;
  salt: string | undefined;
}): Match => {
  const { commitment, value, salt } = args;
  if (value === undefined || salt === undefined) return 'erased';
  const found = commit({ value, salt: readSalt(salt) });
  return found === commitment ? 'same' : 'differs';
};

/** What a record may not have, and then it commits to nothing. */
const matchOfOptional = (args: {
  commitment: string | null;
  value: JsonValue | undefined;
  salt: string | undefined;
}): Match => {
  const { commitment, value, salt } = args;
  if (value === undefined) return 'erased';
  if (commitment === null) return value === null ? 'same' : 'differs';
  return value === null ? 'differs' : matchOf({ commitment, value, salt });
};

/** Who somebody is, and the nature that stays in the clear. */
const whoMatches = (
  record: SupervisionRecord['principal'],
  principal: StoredObservation['observer'] | AuditEntry['content']['principal'],
  salt: string | undefined
): Match[] => {
  if (!principal) return ['erased'];
  const { kind, ...value } = principal;
  return [
    matchOf({ commitment: record.commitment, value, salt }),
    kind === record.kind ? 'same' : 'differs',
  ];
};

const eventMatches = ({ record, content, salts }: AuditEntry): Match[] => {
  const { event, request_digest, decision } = record;
  const { principal, input } = content;
  const { type } = event;
  const isWhole = principal !== undefined && input !== undefined;
  return [
    matchOfOptional({
      commitment: event.id_commitment ?? null,
      value: content.event_id,
      salt: salts.event_id,
    }),
    matchOf({
      commitment: event.input_commitment,
      value: input,
      salt: salts.input,
    }),
    ...whoMatches(record.principal, principal, salts.principal),
    matchOf({
      commitment: request_digest,
      value: isWhole ? { principal, type, input } : undefined,
      salt: salts.request,
    }),
    matchOfOptional({
      commitment: decision.action_commitment,
      value: content.action,
      salt: salts.action,
    }),
  ];
};

type Candidate = SupervisionRecord['inputs'][number]['candidates'][number];

const bodyMatches = (
  candidate: Candidate,
  body: ObservationBody | undefined,
  salt: string | undefined
): Match[] => {
  if (!body) return ['erased'];
  const isPlaced =
    body.observation_id === candidate.observation_id &&
    body.stream_seq === candidate.stream_seq;
  return [
    matchOf({ commitment: candidate.value_commitment, value: body, salt }),
    isPlaced ? 'same' : 'differs',
  ];
};

/**
 * What the host kept of each observation the record names, once each: what is
 * checked here is what is read later. `null` if it is another set.
 */
export const observationsOf = ({
  record,
  observations,
}: AuditEntry): Map<string, StoredObservation> | null => {
  const named = new Set(
    record.inputs.flatMap(({ candidates }) => {
      return candidates.map(({ observation_id }) => {
        return observation_id;
      });
    })
  );
  const stored = new Map<string, StoredObservation>();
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
  stored: Map<string, StoredObservation>
): { evidence: Match; memory: Match } => {
  const { record, content, salts } = entry;
  const matches = [
    ...eventMatches(entry),
    ...record.inputs.flatMap(({ candidates }) => {
      return candidates.flatMap((candidate) => {
        const { body, salt, observer, observer_salt } =
          stored.get(candidate.observation_id) ?? {};
        return [
          ...bodyMatches(candidate, body, salt),
          ...whoMatches(candidate.observer, observer, observer_salt),
        ];
      });
    }),
  ];
  const [evidence = 'same'] = (['differs', 'erased'] as const).filter(
    (match) => {
      return matches.includes(match);
    }
  );
  const memory = matchOf({
    commitment: record.memory_commitment,
    value: content.memory,
    salt: salts.memory,
  });
  return { evidence, memory };
};
