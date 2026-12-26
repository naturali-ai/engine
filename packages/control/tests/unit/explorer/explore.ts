import type { StepResult, SupervisionEvent } from 'src/index';

import { start, tick } from '../fixtures/supervision';
import { age, canonicalOf } from './canonical';
import { type Edge, firstRestless, firstStuck } from './graph';
import {
  apply,
  ask,
  isChange,
  isDue,
  isOverdue,
  pendingOf,
  take,
} from './host';
import {
  type Exploring,
  FIRST_GENERATION,
  NOW,
  type State,
  type Verdict,
} from './model';

type Next<World> = {
  label: string;
  state: State<World>;
  isStill: boolean;
  isChange: boolean;
  reason?: string;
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
  const isBlind = exploring.kind.inputs.some(({ after }, index) => {
    return after !== 'last_action' && inputs[index].status !== 'ok';
  });
  return isBlind && event === tick ? 'acts without evidence' : null;
};

const decided = <W>(args: {
  exploring: Exploring<W>;
  state: State<W>;
  label: string;
  event: SupervisionEvent;
}): Next<W> => {
  const { exploring, state, label, event } = args;
  const result = ask(exploring, state, event);
  const { reason, state_from, state_to } = result.record.decision;
  const isMoved = state_from !== state_to;
  return {
    label: `${label}: ${reason}${isMoved ? ` -> ${state_to}` : ''}`,
    state: take({ exploring, state, event, result }),
    isStill: event === tick,
    isChange: event === tick && isChange(state, result),
    reason,
    what: faultOf({ exploring, state, event, result }),
  };
};

/** A clock would change the supervision, and none is on its way. */
const isAsleep = <W>(exploring: Exploring<W>, state: State<W>): boolean => {
  if (isDue(exploring, state)) return false;
  return isChange(state, ask(exploring, state, tick));
};

const waiting = <W>(exploring: Exploring<W>, state: State<W>): Next<W>[] => {
  const isLate = isDue(exploring, state);
  if (isLate && state.waited >= exploring.slack) return [];
  const { whenOverdue } = exploring.world;
  const older = age(state);
  const aged =
    whenOverdue && isOverdue(exploring, older)
      ? { ...older, world: whenOverdue(older.world) }
      : older;
  const waited = isLate ? state.waited + 1 : 0;
  const isLost = isAsleep(exploring, state) && isAsleep(exploring, aged);
  return [
    {
      label: 'a second',
      state: { ...aged, waited },
      isStill: true,
      isChange: false,
      what: isLost ? 'nobody wakes it' : null,
    },
  ];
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
  const moves = world
    .moves({
      world: state.world,
      memory: { ...memory, entered_at: NOW },
      pending,
    })
    .map((move) => {
      const after = apply(exploring, state, move);
      const { label, sends: event } = move;
      return event
        ? decided({ exploring, state: after, label, event })
        : {
            label,
            state: after,
            ...quiet,
            what: move.executes && isStopped ? 'acts during a stop' : null,
          };
    });
  const stop = {
    label: isStopped ? 'release' : 'stop',
    state: { ...state, isStopped: !isStopped },
    ...quiet,
  };
  return [
    ...(isDue(exploring, state)
      ? [decided({ exploring, state, label: 'clock', event: tick })]
      : []),
    ...moves,
    ...(stops ? [stop] : []),
    ...waiting(exploring, state),
  ];
};

const LONG_AGO = '2000-01-01T00:00:00.000Z';

export const opening = <W>({ kind, config, world }: Exploring<W>): State<W> => {
  const { config: _, ...supervision } = start({ kind, config });
  return {
    supervision: {
      ...supervision,
      head: '',
      generation: FIRST_GENERATION,
      created_at: LONG_AGO,
      memory: { ...supervision.memory, entered_at: NOW },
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

/** The states found so far, each once, and how each was first reached. */
const mapOf = <W>(exploring: Exploring<W>) => {
  const canonical = canonicalOf(exploring);
  const first = canonical(opening(exploring));
  const states = [first];
  const places = new Map([[JSON.stringify(first), 0]]);
  const came = [{ from: 0, label: '' }];
  return {
    states,
    canonical,
    /** Where the state is, now that it was reached. */
    place: (state: State<W>, from: number, label: string): number => {
      const key = JSON.stringify(state);
      const at = places.get(key) ?? states.length;
      if (at === states.length) {
        places.set(key, at);
        states.push(state);
        came.push({ from, label });
      }
      return at;
    },
    pathTo: (at: number): string[] => {
      const path: string[] = [];
      for (let node = at; node > 0; node = came[node].from) {
        path.unshift(came[node].label);
      }
      return path;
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

/** Each state is a long text, and all of them together fill the heap. */
const REMEMBERED = 40_000;

/** Many ways lead to one same state, mostly soon after one another. */
const reachOf = <W>(
  exploring: Exploring<W>,
  { canonical, place }: ReturnType<typeof mapOf<W>>
) => {
  const known = new Map<string, Reached>();
  return ({ state: raw, label }: Next<W>, from: number): Reached => {
    const key = JSON.stringify(raw);
    const found = known.get(key);
    if (found) return found;
    const state = canonical(raw);
    const pending = pendingOf(exploring, state);
    const broken = exploring.world.broken?.({ world: state.world, pending });
    const reached = { to: place(state, from, label), broken };
    if (known.size >= REMEMBERED) known.clear();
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
  const { states, pathTo } = map;
  const reach = reachOf(exploring, map);
  const edges: Edge[] = [];
  const reasons = new Set<string>();
  const answer = (broken: Verdict['broken']): Verdict => {
    return { states: states.length, reasons: [...reasons].sort(), broken };
  };
  // The list grows while it is read.
  for (const [from, state] of states.entries()) {
    const ways = nextOf(exploring, state).map((next) => {
      return { ...next, ...reach(next, from) };
    });
    for (const { label, isStill, isChange, reason, ...way } of ways) {
      const { to, broken } = way;
      const what = way.what ?? broken;
      if (what) return answer({ what, path: [...pathTo(from), label] });
      if (reason) reasons.add(reason);
      edges.push({ from, to, isStill, isChange });
    }
    if (states.length > limit) {
      return answer({ what: `has more than ${limit} states`, path: [] });
    }
  }
  const fault = faultOfWhole(exploring, states, edges);
  return answer(fault && { what: fault.what, path: pathTo(fault.at) });
};
