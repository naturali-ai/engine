import type { JsonObject, JsonValue } from '../json';
import type { Principal } from '../kind/roles';
import type { PrincipalKind } from '../kind/types';

/** The highest `stream_seq` of each watched stream, by the id of the stream. */
export type Seen = Record<string, number>;

/** A decision that later evidence is counted from. */
type Anchor = { generation: number; evaluated_at: string; seen: Seen };

/** What the kind declares, and the three keys that the core owns. */
export type Memory = JsonObject & {
  state: string;
  entered_at: string;
  open_action: number;
};

/**
 * A supervision as its last record left it. The host stores it and reads no
 * rule.
 */
export type Supervision = {
  supervision_id: string;
  created_at: string;
  kind_digest: string;
  config: JsonObject;
  config_commitment: string;
  generation: number;
  /** The digest of the last record, or the genesis. */
  head: string;
  memory: Memory;
  /** When it was opened or last decided. */
  evaluated_at: string;
  closed: boolean;
  last_action: Anchor | null;
  last_settle: Anchor | null;
};

/** One whose config may have been erased, and is then only committed to. */
export type AuditedSupervision = Omit<Supervision, 'config'> &
  Partial<Pick<Supervision, 'config'>>;

/** A principal, who is behind the credential and whom it acts for. */
export type Sender = Principal & { identity: string; acts_for: JsonValue };

export type SupervisionEvent = {
  /** `null` for the clock. */
  id: string | null;
  type: string;
  input: JsonValue;
  /**
   * Why the host woke the supervision. Written in the clear, so never by a
   * caller.
   */
  cause: JsonValue;
  principal: Sender;
};

/** Who somebody is, with only their nature in the clear. */
export type Committed = { kind: PrincipalKind; commitment: string };

/** An observation as a record names it. */
export type Evidence = {
  observation_id: string;
  stream_seq: number;
  commitment: string;
  observer: Committed;
};

/** One observation, and what happened to it since. */
export type Observation = {
  observation_id: string;
  stream_id: string;
  stream_seq: number;
  subject: string;
  name: string;
  revision: string | null;
  value: JsonValue;
  observed_at: string;
  recorded_at: string;
  valid_until: string | null;
  causation: string | null;
  /** The observation that withdrew this one, later in the stream. */
  withdrawn_by: Evidence | null;
  redacted: boolean;
  observer: Principal & { identity: string };
  value_commitment: string;
  observer_commitment: string;
};
