import type { JsonObject, JsonValue } from '../json';

/** The rules that admit a kind and decide by it. */
export const EVALUATOR = 'control/1';

/** The shape of a kind. */
export const FORMAT = 'kind/1';

export const PRINCIPAL_KINDS = ['agent', 'human', 'service'] as const;

export type PrincipalKind = (typeof PRINCIPAL_KINDS)[number];

/** The words a kind chooses from, read by its format and by its types. */
export const WORDS = {
  meaning: ['calls', 'rests', 'waits'],
  pick: ['all', 'latest'],
  role: ['actor', 'executor', 'observer', 'provisioner'],
  since: ['last_action', 'last_settle', 'supervision_opened'],
} as const;

type Word<Name extends keyof typeof WORDS> = (typeof WORDS)[Name][number];

export type Role = {
  class: Word<'role'>;
  events?: string[];
  /** What it takes: every role says so, but for the executor. */
  principal_kind?: PrincipalKind[];
};

export type KindInput = {
  name: string;
  observation: { subject: JsonValue; name: string; revision?: JsonValue };
  observer: string;
  since: Word<'since'>;
  causation?: true;
  max_age?: JsonValue;
  pick: Word<'pick'>;
  /** A reading whose value it lets not in is `invalid`. */
  value: JsonObject;
};

/** What a state is to who follows: it rests, it waits, or it calls a person. */
export type Meaning = Word<'meaning'>;

/** What a decision does to the open action. */
export type Effect = 'acts' | 'confirms' | 'keeps' | 'settles';

export type Outcome = { status: string; reason: string; to?: string };

export type Exit = Outcome & { to: string };

export type Confirm = Exit & { id: string; when: JsonValue };

export type Row = Outcome & {
  id: string;
  when: JsonValue;
  action?: { [key: string]: JsonValue };
  /** The time the action is good until, or `null` as long as its state is. */
  until?: JsonValue;
  set?: { [key: string]: JsonValue };
  settle?: true;
};

export type Handler = {
  needs?: string[];
  on_missing?: Outcome;
  rows: Row[];
};

export type State = {
  meaning: Meaning;
  confirm?: Confirm[];
  timeout?: Exit & { after: JsonValue };
  on: Record<string, Handler>;
};

/**
 * The rule of a supervision, as data: a state machine.
 */
export type Kind = {
  format: typeof FORMAT;
  key: string;
  version: number;
  evaluator: typeof EVALUATOR;
  config: JsonObject;
  config_invariants?: JsonValue[];
  roles: Record<string, Role>;
  /** What somebody sends. The clock and the close are the core's. */
  events: Record<string, { input?: JsonObject }>;
  statuses: string[];
  reasons: Record<string, string>;
  inputs: KindInput[];
  memory: {
    schema: JsonObject;
    initial: { [key: string]: JsonValue };
  };
  machine: {
    initial: string;
    states: Record<string, State>;
    default?: Record<string, Handler>;
  };
};

/** The state, when the supervision entered it, and the open action or 0. */
export const RESERVED_MEMORY = ['state', 'entered_at', 'open_action'];
