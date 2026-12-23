import type {
  JsonObject,
  JsonValue,
  Kind,
  Line,
  LineEvent,
  Memory,
  Observation,
  StepResult,
} from 'src/index';

import type { run } from '../fixtures/line';

/** The time never moves: what is in the past moves away from it. */
export const NOW = '2026-01-01T10:00:00.000Z';

export const JUST_BEFORE = '2026-01-01T09:59:59.999Z';

/** Where the generations start, so that no quantity is taken for one. */
export const FIRST_GENERATION = 2 ** 40;

/** What happens in the world, or what somebody in it asks of the line. */
export type Move<World> = {
  label: string;
  world?: World;
  /** A meter records this, or takes back the last it recorded. */
  observes?: Partial<Observation> & { stream_id: string };
  withdraws?: { stream_id: string };
  sends?: LineEvent;
  /** The executor carries out the pending action. */
  executes?: true;
};

/**
 * A small model of what a kind controls, apart from its rule. It holds only
 * what can still matter, so that its states are few. A key named
 * `observed_at` holds the time a measure was taken.
 */
export type World<State> = {
  initial: State;
  /** All that may happen now, in any order, each at once. */
  moves: (args: {
    world: State;
    memory: Memory;
    /** What the host lists for the executor. */
    pending: JsonObject | null;
  }) => Move<State>[];
  /** The world after a decision. */
  follow?: (args: {
    world: State;
    event: LineEvent;
    result: StepResult;
  }) => State;
  /** What must never be true of the world. */
  broken?: (args: {
    world: State;
    pending: JsonObject | null;
  }) => string | null;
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
  /** The seconds a line that is due may wait for the clock. */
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
  line: Omit<Line, 'config'>;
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

export type Verdict = {
  states: number;
  /** The reasons some decision gave: a rule never reached is not proved. */
  reasons: string[];
  /** The first thing that went wrong, and the shortest way there. */
  broken: { what: string; path: string[] } | null;
};

/** Every value in a JSON, rebuilt from what `visit` answers for each leaf. */
export const mapLeaves = <T>(
  value: T,
  visit: (leaf: JsonValue, key: string) => JsonValue
): T => {
  const walk = (node: JsonValue, key: string): JsonValue => {
    if (Array.isArray(node)) {
      return node.map((item) => {
        return walk(item, key);
      });
    }
    if (typeof node !== 'object' || node === null) return visit(node, key);
    return Object.fromEntries(
      Object.entries(node).map(([name, item]) => {
        return [name, walk(item, name)];
      })
    );
  };
  return walk(value as JsonValue, '') as T;
};

const CAUSATION = /^line:line_1:(\d+)$/;

/** The generation that a leaf is or names, whatever its key. */
export const generationIn = (leaf: JsonValue): number | null => {
  const named = typeof leaf === 'string' ? CAUSATION.exec(leaf)?.[1] : leaf;
  const generation = Number(named);
  return generation > FIRST_GENERATION ? generation : null;
};
