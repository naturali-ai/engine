import { END_OF_FUNCTION } from './endOfFunction';

/**
 * A supervision is what its records add up to, from `at_rest` on by `next`.
 * Each trigger keeps the row there, and an audit asks `holds` whether it is.
 * `STABLE`: all that an audit reads is of one snapshot.
 */
export const SUPERVISION_AT_REST = `
  CREATE OR REPLACE FUNCTION supervisions_at_rest(it supervisions)
  RETURNS supervisions STABLE AS $$
  BEGIN
    it.generation := 0;
    it.last_evaluated_at := it.created_at;
    it.status := NULL;
    it.changed_generation := 0;
    it.last_action_generation := NULL;
    it.last_settle_generation := NULL;
    it.action_until := NULL;
    it.review_generation := NULL;
    it.stuck_generation := NULL;
    it.held := false;
    it.next_wake_at := it.created_at;
    it.seen_by_clock := '{}';
    it.closed_at := NULL;
    it.wake_attempted_at := NULL;
    RETURN it;
  END ${END_OF_FUNCTION}`;

/**
 * `NULL` where no record follows. A change here makes an audit refuse the rows
 * that hold what it decided before: a migration must fold them again.
 */
export const SUPERVISION_NEXT = `
  CREATE OR REPLACE FUNCTION supervisions_next(it supervisions)
  RETURNS supervisions STABLE AS $$
  DECLARE
    content record;
    written jsonb;
    decision jsonb;
    status text;
    moved boolean;
    at timestamptz;
    wake timestamptz;
  BEGIN
    SELECT * INTO content FROM supervision_records
     WHERE supervision_id = it.id AND generation = it.generation + 1;
    written := content.record;
    at := written->>'evaluated_at';
    IF ((written->>'generation')::integer = it.generation + 1
        AND written->>'supervision_id' = it.public_id
        AND written->>'prev' = it.head
        AND at >= it.last_evaluated_at
        AND it.closed_at IS NULL) IS NOT TRUE THEN
      RETURN NULL;
    END IF;

    decision := written->'decision';
    status := decision->>'status';
    wake := decision->>'wake_at';
    it.generation := it.generation + 1;
    it.head := written->>'digest';
    it.status := status;
    moved := EXISTS (
      SELECT FROM unnest(ARRAY['state', 'entered_at', 'open_action']) AS key
       WHERE it.memory->>key IS DISTINCT FROM content.memory->>key
    );
    -- Where one of them is erased, the decision tells the same.
    IF it.memory IS NULL OR content.memory IS NULL THEN
      moved := decision->>'effect' <> 'keeps'
        OR decision->>'state_from' <> decision->>'state_to';
    END IF;
    IF it.memory::jsonb <> content.memory::jsonb THEN
      it.changed_generation := it.generation;
    END IF;
    it.memory := content.memory;
    it.last_evaluated_at := at;
    IF decision->>'action_commitment' IS NOT NULL THEN
      it.last_action_generation := it.generation;
      it.action_until := (decision->>'action_until')::timestamptz;
    ELSIF moved THEN
      it.action_until := NULL;
    END IF;
    IF decision->>'meaning' <> 'calls' THEN
      it.review_generation := NULL;
    ELSIF it.review_generation IS NULL
        OR decision->>'state_from' <> decision->>'state_to' THEN
      it.review_generation := it.generation;
    END IF;
    IF decision->>'effect' = 'settles' THEN
      it.last_settle_generation := it.generation;
    END IF;
    IF written->'event'->>'type' = 'close' THEN
      it.closed_at := at;
      it.review_generation := NULL;
      it.stuck_generation := NULL;
    END IF;

    IF written->'event'->>'id_commitment' IS NOT NULL THEN
      -- Only the clock consumes what is due, even what is already past.
      it.next_wake_at := LEAST(it.next_wake_at, wake);
      RETURN it;
    END IF;
    it.next_wake_at := wake;
    it.seen_by_clock := written->'seen';
    IF status NOT IN ('HELD', 'CONTROL_INVALID') THEN
      it.stuck_generation := NULL;
    ELSIF it.stuck_generation IS NULL OR it.held <> (status = 'HELD') THEN
      it.stuck_generation := it.generation;
    END IF;
    it.held := status = 'HELD';
    RETURN it;
  END ${END_OF_FUNCTION}`;

/** As it is without its content: nothing decides it, and nothing is to be done. */
export const SUPERVISION_ENDED = `
  CREATE OR REPLACE FUNCTION supervisions_ended(it supervisions)
  RETURNS supervisions STABLE AS $$
  BEGIN
    it.memory := NULL;
    it.action_until := NULL;
    IF it.closed_at IS NULL THEN
      it.closed_at := it.content_redacted_at;
      it.review_generation := NULL;
      it.stuck_generation := NULL;
    END IF;
    RETURN it;
  END ${END_OF_FUNCTION}`;

/**
 * Whether `kept`, begun as `given`, is what all its records add up to. Whether
 * an erased memory changed nobody can say, so there `kept` is believed.
 */
export const SUPERVISION_HOLDS = `
  CREATE OR REPLACE FUNCTION supervisions_holds(kept supervisions, given jsonb)
  RETURNS boolean STABLE AS $$
  DECLARE
    it supervisions;
    after supervisions := jsonb_populate_record(kept, given);
  BEGIN
    after := supervisions_at_rest(after);
    WHILE after.id IS NOT NULL LOOP
      it := after;
      after := supervisions_next(it);
      IF it.memory IS NULL OR after.memory IS NULL THEN
        after.changed_generation
          := LEAST(kept.changed_generation, after.generation);
      END IF;
    END LOOP;
    it.wake_attempted_at := kept.wake_attempted_at;
    IF kept.content_redacted_at IS NOT NULL THEN
      it := supervisions_ended(it);
    END IF;
    RETURN to_jsonb(it) = to_jsonb(kept);
  END ${END_OF_FUNCTION}`;
