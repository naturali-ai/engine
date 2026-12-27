import type {
  JsonObject,
  JsonValue,
  Kind,
  Memory,
  Observation,
  StepResult,
  Supervision,
} from 'src/index';
import type { SupervisionEvent } from 'src/supervision/types';

import type { run } from '../fixtures/supervision';

/** The time never moves: what is in the past moves away from it. */
export const NOW = '2026-01-01T10:00:00.000Z';

export const JUST_BEFORE = '2026-01-01T09:59:59.999Z';

/** Where the generations start, so that no quantity is taken for one. */
export const FIRST_GENERATION = 2 ** 40;

/**
 * What happens in the world, or what somebody in it asks of the supervision.
 */
export type Move<World> = {
  label: string;
  world?: World;
  /** A meter records this, or takes back its last, or that of each revision. */
  observes?: Partial<Observation> & { stream_id: string };
  withdraws?: { stream_id: string; revision?: string };
  sends?: SupervisionEvent;
  /** The executor carries out the pending action. */
  executes?: true;
};

/**
 * A small model of what a kind controls, apart from its rule. It holds only
 * what can still matter, so that its states are few. A key named
 * `observed_at` holds the time a measure was taken. The world only keeps a time
 * and hands it on: one older than all the kind reads is just old, so a delay of
 * its own is not found by its length.
 */
export type World<State> = {
  initial: State;
  /** All that may happen now, each at once. The memory was entered `NOW`. */
  moves: (args: {
    world: State;
    memory: Memory;
    /** What the host lists for the executor. */
    pending: JsonObject | null;
  }) => Move<State>[];
  /** The world after a decision. */
  follow?: (args: {
    world: State;
    event: SupervisionEvent;
    result: StepResult;
    /** What the host held as it was decided. */
    readings: Observation[];
  }) => State;
  /** What must never be true of the world. */
  broken?: (args: {
    world: State;
    pending: JsonObject | null;
  }) => string | null;
  /** The world as the deadline of the state passes. */
  whenOverdue?: (world: State) => State;
  /** Whether there is nothing left to correct. */
  isGood?: (world: State) => boolean;
};

export type HostDefect =
  | 'a_person_consumes_the_deadline'
  | 'a_reading_wakes_nobody'
  | 'a_release_wakes_nobody'
  | 'a_withdrawal_wakes_nobody'
  | 'the_executor_ignores_a_stop'
  | 'the_executor_reads_old_decisions';

export type Decide = typeof run;

export type Exploring<State> = {
  kind: Kind;
  config: JsonObject;
  world: World<State>;
  /** The seconds a supervision that is due may wait for the clock. */
  slack: number;
  /** Whether somebody may stop the project, and release it. */
  stops?: boolean;
  /** More states than this is a failure, and not an answer. */
  limit?: number;
  /** A rule of the host that a planted defect removes. */
  defect?: HostDefect;
  /** The step of the core, or the same with a planted defect. */
  decide?: Decide;
};

export type State<World> = {
  /** Its config never changes, so it is not part of the state. */
  supervision: Omit<Supervision, 'config'>;
  readings: Observation[];
  pending: JsonObject | null;
  /** Something of a stream it watches was recorded since its last clock. */
  isUnseen: boolean;
  isHeld: boolean;
  isStopped: boolean;
  next_wake_at: string | null;
  /** The seconds it has been due. */
  waited: number;
  world: World;
};

/** What a host sees of one thing that happens, as any host can repeat it. */
export type Step = {
  observes?: Omit<Partial<Observation>, 'observed_at'> & {
    /** The whole seconds since it was measured. */
    ago: number;
  };
  /** The last observation of the stream is taken back. */
  withdraws?: Move<never>['withdraws'];
  sends?: { type: string; input: JsonValue; by: string };
  /** The executor finds this action, and takes it. */
  takes?: JsonObject;
  stops?: boolean;
  /** The clock decides. */
  clock?: true;
  /** So many seconds pass. */
  wait?: number;
  /** What was decided, the state it leads to, and the action then asked for. */
  reason?: string;
  state?: string;
  pending?: JsonObject | null;
};

export type Verdict = {
  states: number;
  /** The reasons some decision gave: a rule never reached is not proved. */
  reasons: string[];
  /** Each decision, as `from > reason > to`, and a shortest way there. */
  paths: Record<string, Step[]>;
  /** The first thing that went wrong, and the shortest way there. */
  broken: { what: string; path: string[] } | null;
};

// The global objects of a jest sandbox are slow to reach.
const { isArray } = Array;
const { keys } = Object;

/** Every value in a JSON, rebuilt from what `visit` answers for each leaf. */
export const mapLeaves = <T>(
  value: T,
  visit: (leaf: JsonValue, key: string) => JsonValue
): T => {
  const walk = (node: JsonValue, key: string): JsonValue => {
    if (isArray(node)) {
      return node.map((item) => {
        return walk(item, key);
      });
    }
    if (typeof node !== 'object' || node === null) return visit(node, key);
    const rebuilt: JsonObject = {};
    for (const name of keys(node)) {
      rebuilt[name] = walk(node[name], name);
    }
    return rebuilt;
  };
  return walk(value as JsonValue, '') as T;
};

const CAUSATION = /^supervision:sup_1:(\d+)$/;

/** The generation that a leaf is or names, whatever its key. */
export const generationIn = (leaf: JsonValue): number | null => {
  if (typeof leaf === 'number') return leaf > FIRST_GENERATION ? leaf : null;
  if (typeof leaf !== 'string' || !leaf.startsWith('supervision:')) return null;
  const generation = Number(CAUSATION.exec(leaf)?.[1]);
  return generation > FIRST_GENERATION ? generation : null;
};
