import type { JsonObject, JsonValue } from '../json';

export type PrincipalKind = 'agent' | 'human' | 'service';

export type Role = {
  class: 'actor' | 'executor' | 'observer' | 'provisioner';
  events?: string[];
  principal_kind?: PrincipalKind[];
};

export type KindInput = {
  name: string;
  observation: { subject: JsonValue; name: string; revision?: JsonValue };
  observer: string;
  after: 'last_action' | 'last_settle' | 'line_opened';
  causation?: true;
  max_age?: number;
  age_from?: 'observed' | 'recorded';
  pick: 'all' | 'latest';
};

export type Outcome = { status: string; reason: string; to?: string };

export type Exit = Outcome & { to: string };

export type Confirm = Exit & { id: string; when: JsonValue };

export type Row = Outcome & {
  id: string;
  when: JsonValue;
  action?: { [key: string]: JsonValue };
  set?: { [key: string]: JsonValue };
  settle?: true;
};

export type Handler = {
  needs?: string[];
  on_missing?: Outcome;
  refuse?: { id: string; when: JsonValue; reason: string }[];
  rows: Row[];
};

export type State = {
  confirm?: Record<string, Confirm[]>;
  timeout?: Exit & { after: JsonValue };
  on: Record<string, Handler>;
};

/** The rule of a line, as data: a state machine in the format `kind/1`. */
export type Kind = {
  format: 'kind/1';
  key: string;
  version: number;
  evaluator: 'control/1';
  config: JsonObject;
  config_invariants?: JsonValue[];
  roles: Record<string, Role>;
  events: Record<string, { class: 'actor' | 'clock'; input?: JsonObject }>;
  statuses: string[];
  reasons: Record<string, string>;
  inputs: KindInput[];
  memory: {
    schema: JsonObject;
    initial: { [key: string]: JsonValue };
    max_bytes: number;
  };
  machine: {
    initial: string;
    states: Record<string, State>;
    default?: Record<string, Handler>;
  };
  x?: JsonValue;
};

/** The state, when the line entered it, and the open action or 0. */
export const RESERVED_MEMORY = ['state', 'entered_at', 'open_action'];

/** Some thirty years: a time plus any delay can still be written. */
export const MAX_SECONDS = 10 ** 9;
