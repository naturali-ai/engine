import {
  digest,
  type JsonObject,
  type StepResult,
  validateConfig,
} from 'src/index';
import type { SupervisionEvent } from 'src/supervision/types';

import { tick } from '../fixtures/supervision';
import { age, canonicalOf } from './canonical';
import { type Edge, firstRestless, firstStuck } from './graph';
import { apply, ask, isDue, isOverdue, pendingOf, take } from './host';
import {
  type Exploring,
  FIRST_GENERATION,
  type Move,
  NOW,
  type State,
  type Step,
  type Verdict,
} from './model';
import { keyOf, once, sharing } from './parts';

type Next<World> = {
  label: string;
  /** Absent where a host sees nothing. */
  step?: Step;
  state: State<World>;
  isStill: boolean;
  isChange: boolean;
  what?: string | null;
};

/** What a decision itself has wrong. */
const faultOf = <W>(args: {
  exploring: Exploring<W>;
  state: State<W>;
  event: SupervisionEvent;
  result: StepResult;
}): string | null => {
  const { exploring, state, event, result } = args;
  const { decision, inputs } = result.record;
  if (decision.status === 'CONTROL_INVALID') return `fails: ${decision.reason}`;
  const isKept = decision.state_from === decision.state_to;
  if (isKept && isOverdue(exploring, state)) return 'ignores the deadline';
  if (!result.action) return null;
  if (state.supervision.memory.open_action !== 0)
    return 'acts with an action open';
  // What follows an action is no evidence for one.
  const isBlind = exploring.kind.inputs.some(({ since }, index) => {
    return since !== 'last_action' && inputs[index].status !== 'ok';
  });
  return isBlind && event === tick ? 'acts without evidence' : null;
};

const decided = <W>(args: {
  exploring: Exploring<W>;
  state: State<W>;
  label: string;
  step: Step;
  event: SupervisionEvent;
}): Next<W> => {
  const { exploring, state, label, step, event } = args;
  const answer = ask(exploring, state, event);
  const { result } = answer;
  const { reason, state_from, state_to } = result.record.decision;
  const isMoved = state_from !== state_to;
  const after = take({ exploring, state, event, answer });
  const pending = pendingOf(exploring, after);
  return {
    label: `${label}: ${reason}${isMoved ? ` -> ${state_to}` : ''}`,
    step: { ...step, reason, state: state_to, pending },
    state: after,
    isStill: event === tick,
    isChange: event === tick && answer.isChange,
    what: faultOf({ exploring, state, event, result }),
  };
};

/** A clock would change the supervision, and none is on its way. */
const isAsleep = <W>(exploring: Exploring<W>, state: State<W>): boolean => {
  if (isDue(exploring, state)) return false;
  return ask(exploring, state, tick).isChange;
};

const waiting = <W>(exploring: Exploring<W>, state: State<W>): Next<W>[] => {
  const isLate = isDue(exploring, state);
  if (isLate && state.waited >= exploring.slack) return [];
  const { whenOverdue } = exploring.world;
  const older = age(exploring, state);
  const aged =
    whenOverdue && isOverdue(exploring, older)
      ? { ...older, world: whenOverdue(older.world) }
      : older;
  const waited = isLate ? state.waited + 1 : 0;
  const isLost = isAsleep(exploring, state) && isAsleep(exploring, aged);
  return [
    {
      label: 'a second',
      step: { wait: 1 },
      state: { ...aged, waited },
      isStill: true,
      isChange: false,
      what: isLost ? 'nobody wakes it' : null,
    },
  ];
};

const stepOf = <W>(
  { observes, withdraws, sends, executes }: Move<W>,
  pending: JsonObject | null
): Step | undefined => {
  if (observes) {
    const { observed_at = NOW, ...observation } = observes;
    const ago = Math.floor((Date.parse(NOW) - Date.parse(observed_at)) / 1000);
    return { observes: { ...observation, ago } };
  }
  if (withdraws) return { withdraws };
  if (executes && pending) return { takes: pending };
  if (!sends) return undefined;
  const { type, input, principal } = sends;
  return { sends: { type, input, by: principal.id } };
};

/** Everything that may happen next. */
export const nextOf = <W>(
  exploring: Exploring<W>,
  state: State<W>
): Next<W>[] => {
  const { world, stops } = exploring;
  const { supervision, isStopped } = state;
  const { memory } = supervision;
  const pending = pendingOf(exploring, state);
  const quiet = { isStill: false, isChange: false };
  const known = [state.world, memory, pending];
  const moves = once(exploring, ['moves', ...known], () => {
    const args = {
      world: state.world,
      memory: { ...memory, entered_at: NOW },
      pending,
    };
    return world.moves(args).map((move) => {
      return { move, step: stepOf(move, pending) };
    });
  }).map(({ move, step }) => {
    const after = apply(exploring, state, move);
    const { label, sends: event } = move;
    return event && step
      ? decided({ exploring, state: after, label, step, event })
      : {
          label,
          step,
          state: after,
          ...quiet,
          what: move.executes && isStopped ? 'acts during a stop' : null,
        };
  });
  const stop = {
    label: isStopped ? 'release' : 'stop',
    step: { stops: !isStopped },
    state: { ...state, isStopped: !isStopped },
    ...quiet,
  };
  return [
    ...(isDue(exploring, state)
      ? [
          decided({
            exploring,
            state,
            label: 'clock',
            step: { clock: true },
            event: tick,
          }),
        ]
      : []),
    ...moves,
    ...(stops ? [stop] : []),
    ...waiting(exploring, state),
  ];
};

const LONG_AGO = '2000-01-01T00:00:00.000Z';

/** Opened by hand: a planted defect may be one that the core never opens. */
export const opening = <W>({ kind, config, world }: Exploring<W>): State<W> => {
  const { memory, problems } = validateConfig({ kind, config });
  if (!memory) throw new Error(`the config: ${problems[0]?.message}`);
  const { initial: state } = kind.machine;
  return {
    supervision: {
      supervision_id: 'sup_1',
      kind_digest: digest(kind),
      config_commitment: '',
      head: '',
      generation: FIRST_GENERATION,
      created_at: LONG_AGO,
      evaluated_at: LONG_AGO,
      closed: false,
      memory: { ...memory, state, entered_at: NOW, open_action: 0 },
      last_action: null,
      last_settle: null,
    },
    readings: [],
    pending: null,
    isUnseen: false,
    isHeld: false,
    isStopped: false,
    next_wake_at: NOW,
    waited: 0,
    world: world.initial,
  };
};

type Came = { from: number; label: string; step?: Step };

/** The states found so far, each once, and how each was first reached. */
const mapOf = <W>(exploring: Exploring<W>) => {
  const canonical = canonicalOf(exploring);
  const first = sharing(exploring, canonical(opening(exploring)));
  const states = [first];
  const places = new Map([[keyOf(exploring, first), 0]]);
  const came: Came[] = [{ from: 0, label: '' }];
  const decisions = new Map<string, Step[]>();
  const cameTo = (at: number): Came[] => {
    const path: Came[] = [];
    for (let node = at; node > 0; node = came[node].from) {
      path.unshift(came[node]);
    }
    return path;
  };
  return {
    states,
    canonical,
    /** Where the state is, now that it was reached. */
    place: (state: State<W>, { from, label, step }: Came): number => {
      const key = keyOf(exploring, state);
      const at = places.get(key) ?? states.length;
      if (at === states.length) {
        places.set(key, at);
        states.push(sharing(exploring, state));
        came.push({ from, label, step });
      }
      return at;
    },
    cameTo,
    decisions,
    /** The first way to each decision is a shortest one. */
    keep: (from: number, { step }: Next<W>): void => {
      if (!step?.reason) return;
      const { state: before } = states[from].supervision.memory;
      const key = `${before} > ${step.reason} > ${step.state}`;
      if (decisions.has(key)) return;
      const path = [...cameTo(from), { step }].flatMap((way) => {
        return way.step ?? [];
      });
      decisions.set(key, path);
    },
  };
};

/** What only the whole of the states can tell. */
const faultOfWhole = <W>(
  { kind, world }: Exploring<W>,
  states: State<W>[],
  edges: Edge[]
): { what: string; at: number } | null => {
  const isGood = states.map(({ supervision, world: reached }) => {
    const isInitial = supervision.memory.state === kind.machine.initial;
    return isInitial && (world.isGood?.(reached) ?? true);
  });
  const stuck = firstStuck(edges, isGood);
  if (stuck >= 0) return { what: 'has no way back', at: stuck };
  const restless = firstRestless(edges, states.length);
  return restless >= 0 ? { what: 'never rests', at: restless } : null;
};

/** Where a state is once reduced, and what is wrong with the world there. */
type Reached = { to: number; broken?: string | null };

/** Many ways lead to one same state. */
const reachOf = <W>(
  exploring: Exploring<W>,
  { canonical, place }: ReturnType<typeof mapOf<W>>
) => {
  const known = new Map<string, Reached>();
  return ({ state: raw, label, step }: Next<W>, from: number): Reached => {
    const key = keyOf(exploring, raw);
    const found = known.get(key);
    if (found) return found;
    const state = canonical(raw);
    const pending = pendingOf(exploring, state);
    const broken = exploring.world.broken?.({ world: state.world, pending });
    const reached = { to: place(state, { from, label, step }), broken };
    known.set(key, reached);
    return reached;
  };
};

/**
 * Follows a kind and the world it controls through every order of events, until
 * no new state appears. The nearest states come first, so the first path that
 * goes wrong is a shortest one.
 */
export const explore = <W>(exploring: Exploring<W>): Verdict => {
  const { limit = 200_000 } = exploring;
  const map = mapOf(exploring);
  const { states, decisions } = map;
  const pathTo = (at: number): string[] => {
    return map.cameTo(at).map(({ label }) => {
      return label;
    });
  };
  const reach = reachOf(exploring, map);
  const edges: Edge[] = [];
  const answer = (broken: Verdict['broken']): Verdict => {
    const paths = Object.fromEntries(decisions);
    const reasons = Object.values(paths).map((path) => {
      return String(path.at(-1)?.reason);
    });
    return {
      states: states.length,
      reasons: [...new Set(reasons)].sort(),
      paths,
      broken,
    };
  };
  // The list grows while it is read.
  for (const [from, state] of states.entries()) {
    const ways = nextOf(exploring, state).map((next) => {
      return { ...next, ...reach(next, from) };
    });
    for (const way of ways) {
      const { label, to, isStill, isChange } = way;
      const what = way.what ?? way.broken;
      if (what) return answer({ what, path: [...pathTo(from), label] });
      map.keep(from, way);
      edges.push({ from, to, isStill, isChange });
    }
    if (states.length > limit) {
      return answer({ what: `has more than ${limit} states`, path: [] });
    }
  }
  const fault = faultOfWhole(exploring, states, edges);
  return answer(fault && { what: fault.what, path: pathTo(fault.at) });
};
