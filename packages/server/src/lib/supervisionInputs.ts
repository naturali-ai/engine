import type { InputQuery, Observation, Seen } from '@naturali/control';

import { db } from '../db';
import type { Transaction } from './dbTransaction';

type Asked = {
  supervisionId: number;
  projectId: number;
  /** What the core asks, by the name of the input. */
  queries: Record<string, InputQuery>;
  transaction: Transaction;
};

type Row = {
  seen: Seen;
  /** Every column of a reading is null when there is none. */
  input: string | null;
  recorded_at: Date;
  observed_at: Date;
  valid_until: Date | null;
} & Omit<
  Observation,
  'observed_at' | 'recorded_at' | 'redacted' | 'valid_until'
>;

/** One more than the core reads, so that it says there are too many. */
const MAX_STREAMS = 65;

/**
 * deferred: a stream past this many of one supervision wakes it no more, until
 * who may observe a subject and name is limited when it is written.
 */
export const MAX_SEEN = 2048;

/**
 * A stream follows the person, and a role the exact credential: what another
 * one of theirs says after does not hide the reading of who observes.
 *
 * deferred: it walks back over each later reading by who does not observe, tens
 * of milliseconds for 100,000 of them. Past that, index a stream by its observer.
 */
const lastWhere = (revision: string): string => {
  return `(SELECT * FROM observations
            WHERE stream_id = stream.id AND withdraws_id IS NULL
              AND ${revision}
              AND asked.observers ->> (observer_type || ' ' || observer_id)
                  IS NOT NULL
              AND observer_kind = ANY(asked.kinds)
            ORDER BY stream_seq DESC LIMIT 1)`;
};

/**
 * The last reading of `stream` that `asked` takes. One condition for both cases
 * would use the index of neither, and read the stream back to the revision.
 */
const LAST = `${lastWhere('asked.revision IS NULL')}
  UNION ALL ${lastWhere('revision = asked.revision')}`;

/**
 * Of each input, the last reading of each stream by who may observe it: the
 * core filters again, but nobody else may hide it or crowd it out, nor may what
 * was observed too early. What was recorded too early is the last of the list.
 */
const READINGS = `
  SELECT asked.input, stream.public_id AS stream_id, stream.subject, stream.name,
         reading.public_id AS observation_id, reading.stream_seq,
         reading.revision, reading.value, reading.observed_at,
         reading.recorded_at, reading.valid_until, reading.causation,
         CASE WHEN withdrawal.id IS NOT NULL THEN json_build_object(
           'observation_id', withdrawal.public_id,
           'stream_seq', withdrawal.stream_seq,
           'commitment', withdrawal.value_commitment,
           'observer', json_build_object('kind', withdrawal.observer_kind,
             'commitment', withdrawal.observer_commitment)) END AS withdrawn_by,
         reading.value_commitment, reading.observer_commitment,
         json_build_object('type', reading.observer_type,
           'id', reading.observer_id, 'kind', reading.observer_kind,
           'identity', reading.observer_identity) AS observer
    FROM asked CROSS JOIN LATERAL (
      SELECT stream.*, last.id AS last_id
        FROM observation_streams stream CROSS JOIN LATERAL (${LAST}) last
       WHERE stream.project_id = :projectId
         AND stream.subject = asked.subject AND stream.name = asked.name
         AND (asked.causation IS NULL OR last.causation = asked.causation)
         AND (asked.observed_at IS NULL OR last.observed_at >= asked.observed_at)
       ORDER BY last.recorded_at DESC, last.id DESC LIMIT ${MAX_STREAMS}
    ) stream
    JOIN observations reading ON reading.id = stream.last_id
    LEFT JOIN observations withdrawal ON withdrawal.withdraws_id = reading.id`;

/** Every stream it watches, whoever observes it. */
const SEEN = `
  SELECT COALESCE(json_object_agg(public_id, last_seq), '{}') AS seen FROM (
    SELECT public_id, last_seq FROM observation_streams
     WHERE project_id = :projectId AND (subject, name) IN (
       SELECT subject, name FROM supervision_watches
        WHERE supervision_id = :supervisionId
     )
     ORDER BY id LIMIT ${MAX_SEEN}
  ) streams`;

const readingOf = (row: Row): Observation => {
  const { seen: _seen, input: _input, valid_until, ...reading } = row;
  return {
    ...reading,
    observed_at: row.observed_at.toISOString(),
    recorded_at: row.recorded_at.toISOString(),
    valid_until: valid_until && valid_until.toISOString(),
    redacted: false,
  };
};

/**
 * What a decision reads, in one statement: were it two, a reading could be in
 * `seen` and not among the candidates, and wake nobody again.
 */
export const readInputs = async (
  args: Asked
): Promise<{ candidates: Record<string, Observation[]>; seen: Seen }> => {
  const { supervisionId, projectId, queries, transaction } = args;
  const asked = Object.entries(queries).map(([input, query]) => {
    const { principal_kind: kinds, since, ...sought } = query;
    return { input, kinds, observed_at: since.observed_at, ...sought };
  });
  // Who observes is looked up by key: a list, walked for each reading, has the
  // plan compiled. No type has a space, so a key names one principal.
  const [found] = await db.sequelize.query(
    `WITH asked AS (
       SELECT input, subject, name, revision, causation, kinds, observed_at, (
                SELECT json_object_agg(concat(type, ' ', id), true)::jsonb
                  FROM json_to_recordset(asked.observers)
                    AS bound(type text, id text)
                 WHERE type NOT LIKE '% %'
              ) AS observers
         FROM json_to_recordset(:asked) AS asked(input text, subject text,
           name text, revision text, causation text, kinds text[],
           observed_at timestamptz, observers json)
     )
     SELECT * FROM (${SEEN}) seen LEFT JOIN (${READINGS}) reading ON true`,
    {
      replacements: { supervisionId, projectId, asked: JSON.stringify(asked) },
      transaction,
    }
  );
  const rows = found as Row[];
  const candidates: Record<string, Observation[]> = Object.create(null);
  for (const row of rows) {
    if (row.input !== null) (candidates[row.input] ??= []).push(readingOf(row));
  }
  return { candidates, seen: rows[0].seen };
};
