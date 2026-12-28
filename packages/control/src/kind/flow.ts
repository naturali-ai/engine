import { readsRoot } from '../expr/reads';
import { isJsonObject } from '../json';
import { compileSchema } from '../schema';
import {
  CLOCK,
  effectOf,
  eventsOf,
  expressionsIn,
  handlerIn,
  own,
} from './machine';
import type { KindProblem } from './problem';
import { takesOnlyPeople } from './roles';
import type { Effect, Exit, Kind, Outcome } from './types';

/** One way a state decides, and what it does to the open action. */
type Step = {
  at: string;
  /** `undefined` for evidence and the deadline, which no handler decides. */
  event?: string;
  from: string;
  to: string;
  effect: Effect;
  /** It names the state it is in, which has a deadline or must be left. */
  isStill: boolean;
  /** Taken whatever the evidence says, or with none. */
  assured: boolean;
  /** Taken with nobody sending it: by evidence, the deadline or the clock. */
  isUnasked: boolean;
  /** Taken by the clock for want of evidence. */
  isBlind?: boolean;
};

/** The steps of each state. */
type Steps = Map<string, Step[]>;

type Position = { state: string; open: boolean };

/** The events that only people send. */
const humanEvents = (kind: Kind): Set<string> => {
  const human = new Set<string>();
  const others = new Set<string>();
  for (const role of Object.values(kind.roles)) {
    const senders = takesOnlyPeople(role) ? human : others;
    for (const event of role.events ?? []) senders.add(event);
  }
  for (const event of others) human.delete(event);
  return human;
};

const OUTCOMES = ['cancelled', 'done'];

const asksOutcome = (kind: Kind, event: string): boolean => {
  const input = own(kind.events, event)?.input;
  if (!input || !isJsonObject(input.properties)) return false;
  const { outcome } = input.properties;
  if (!isJsonObject(outcome) || !Array.isArray(outcome.enum)) return false;
  const accepts = compileSchema(outcome);
  return (
    Array.isArray(input.required) &&
    input.required.includes('outcome') &&
    outcome.enum.every((value) => {
      return typeof value === 'string' && OUTCOMES.includes(value);
    }) &&
    OUTCOMES.every((value) => {
      return accepts(value).mismatches.length === 0;
    })
  );
};

type Placed = NonNullable<ReturnType<typeof handlerIn>>;

/** Whether bad evidence could stop what the handler decides. */
const readsEvidence = (placed: Placed): boolean => {
  return (
    !!placed.handler.needs?.length ||
    expressionsIn(placed).some(({ expression }) => {
      return readsRoot({ expression, roots: ['inputs'] });
    })
  );
};

const handlerSteps = (args: {
  kind: Kind;
  human: Set<string>;
  state: string;
  event: string;
}): Step[] => {
  const { kind, human, state, event } = args;
  const placed = handlerIn(args);
  if (!placed) return [];
  const { at, handler } = placed;
  const isBlind = event === CLOCK;
  const assured = isBlind
    ? !handler.needs?.length
    : human.has(event) && !readsEvidence(placed);
  const step = (place: string, outcome: Outcome, effect: Effect): Step => {
    return {
      at: `${at}/${place}`,
      event,
      from: state,
      to: outcome.to ?? state,
      effect,
      isStill: outcome.to === state && !!kind.machine.states[state].timeout,
      assured,
      isUnasked: event === CLOCK,
    };
  };
  return [
    ...(handler.on_missing
      ? [{ ...step('on_missing', handler.on_missing, 'keeps'), isBlind }]
      : []),
    ...handler.rows.map((row, index) => {
      return step(`rows/${index}`, row, effectOf(row));
    }),
  ];
};

const stepsOf = (args: {
  kind: Kind;
  human: Set<string>;
  state: string;
}): Step[] => {
  const { kind, human, state } = args;
  const { confirm, timeout } = kind.machine.states[state];
  const at = `/machine/states/${state}`;
  const exit = (
    place: string,
    { to }: Exit,
    effect: 'confirms' | 'keeps'
  ): Step => {
    return {
      at: `${at}/${place}`,
      from: state,
      to,
      effect,
      isStill: to === state,
      // A deadline comes whatever the evidence says.
      assured: effect === 'keeps',
      isUnasked: true,
    };
  };
  return [
    ...(confirm ?? []).map((row, index) => {
      return exit(`confirm/${index}`, row, 'confirms');
    }),
    ...(timeout ? [exit('timeout', timeout, 'keeps')] : []),
    ...eventsOf(kind).flatMap((event) => {
      return handlerSteps({ kind, human, state, event });
    }),
  ];
};

const isOpenAfter = (position: Position, { effect }: Step): boolean => {
  if (effect === 'keeps') return position.open;
  return effect === 'acts';
};

/** Every state the machine may be in, with and without an open action. */
const reach = (args: { initial: string; steps: Steps }): Position[] => {
  const pending: Position[] = [{ state: args.initial, open: false }];
  const reached = new Map<string, Position>();
  for (let position = pending.pop(); position; position = pending.pop()) {
    const key = `${position.open} ${position.state}`;
    if (reached.has(key)) continue;
    reached.set(key, position);
    for (const step of args.steps.get(position.state) ?? []) {
      pending.push({ state: step.to, open: isOpenAfter(position, step) });
    }
  }
  return [...reached.values()];
};

/** The states from where the deadline and people alone settle an open action. */
const settleable = (steps: Step[]): Set<string> => {
  const states = new Set<string>();
  for (let size = -1; size !== states.size;) {
    size = states.size;
    for (const { event, from, to, effect, assured } of steps) {
      if (!assured || event === CLOCK) continue;
      if (effect === 'settles' || states.has(to)) states.add(from);
    }
  }
  return states;
};

/** A person leaves the state by it, whatever the evidence says. */
const isByPerson = ({ assured, isUnasked, from, to }: Step): boolean => {
  return assured && !isUnasked && to !== from;
};

/**
 * The states that keep nobody waiting for ever: they rest with their evidence,
 * or a person or the deadline ends them. Each move starts the deadline again, so
 * a circle of waits ends nowhere.
 */
const endingWaits = (kind: Kind, steps: Steps): Set<string> => {
  const ending = new Set<string>();
  const { states } = kind.machine;
  const endsBy = ({ to }: Step): boolean => {
    return states[to].meaning !== 'waits' || ending.has(to);
  };
  const isEnding = (state: string, taken: Step[]): boolean => {
    const { meaning, timeout } = states[state];
    const isLeftBlind = taken.some(({ isBlind, to }) => {
      return isBlind && to === state;
    });
    if (meaning === 'rests' && !isLeftBlind) return true;
    const isEndedByPerson = taken.some((step) => {
      return isByPerson(step) && endsBy(step);
    });
    // The clock never stays, and where it leads somebody else ends the wait.
    const isLeftAtOnce = taken.every(({ isUnasked, to }) => {
      return !isUnasked || ending.has(to);
    });
    const isEndedByTime = taken.every((step) => {
      return !step.isUnasked || step.to === state || endsBy(step);
    });
    return (
      isEndedByPerson ||
      isLeftAtOnce ||
      (timeout !== undefined && isEndedByTime)
    );
  };
  for (let size = -1; size !== ending.size;) {
    size = ending.size;
    for (const [state, taken] of steps) {
      if (isEnding(state, taken)) ending.add(state);
    }
  }
  return ending;
};

/**
 * Where a state is left with no evidence: at once by the clock, or else at its
 * deadline, unless a person may leave it before.
 */
const leftWithout = (taken: Step[] = []): Step[] => {
  const left = taken.filter(({ from, to, isUnasked }) => {
    return isUnasked && to !== from;
  });
  const missing = left.find(({ isBlind }) => {
    return isBlind;
  });
  if (missing) return [missing];
  return left.filter(({ event, assured }) => {
    return assured && (event === CLOCK || !taken.some(isByPerson));
  });
};

/** Whether the clock brings back, with no evidence, who no person may take out. */
const isRound = (steps: Steps, state: string): boolean => {
  const reached = new Set<string>();
  const follow = (from: string) => {
    for (const { to } of leftWithout(steps.get(from))) reached.add(to);
  };
  follow(state);
  // It goes on to what is added meanwhile.
  reached.forEach(follow);
  return reached.has(state) && !steps.get(state)?.some(isByPerson);
};

type Refuse = (code: KindProblem['code'], at: string, message: string) => void;

const refuseExits = (kind: Kind, steps: Steps, refuse: Refuse): void => {
  const ending = endingWaits(kind, steps);
  for (const [state, taken] of steps) {
    for (const { at, isStill } of taken) {
      if (!isStill) continue;
      refuse(
        'no_exit',
        `${at}/to`,
        'an outcome that names its own state neither leaves it nor starts its deadline again'
      );
    }
    const isOwed = taken.some(({ isBlind }) => {
      return isBlind || kind.machine.states[state].meaning !== 'rests';
    });
    const isKept = isOwed && isRound(steps, state);
    if (ending.has(state) && !isKept) continue;
    refuse(
      'no_exit',
      `/machine/states/${state}`,
      'the clock may wait forever here, and no deadline or person ends it'
    );
  }
};

const refuseActions = (
  { kind, human, steps }: { kind: Kind; human: Set<string>; steps: Step[] },
  refuse: Refuse
): void => {
  for (const { at, event, from, to, effect } of steps) {
    const { timeout } = kind.machine.states[to];
    if (effect === 'acts' && (to === from || !timeout)) {
      refuse(
        'bad_action',
        `${at}/to`,
        'an action leads to another state, and that one has a timeout'
      );
    }
    if (event === undefined || effect !== 'settles') continue;
    if (human.has(event) && asksOutcome(kind, event)) continue;
    refuse(
      'bad_settle',
      `${at}/settle`,
      'only people settle, in an event whose input requires `outcome`, done or cancelled'
    );
  }
};

const refuseOpen = (
  { positions, steps }: { positions: Position[]; steps: Steps },
  refuse: Refuse
): void => {
  const settled = settleable([...steps.values()].flat());
  for (const { state, open } of positions) {
    for (const { at, effect } of steps.get(state) ?? []) {
      if (open && effect === 'acts') {
        const message = 'an action may be decided while another is open';
        refuse('bad_action', `${at}/action`, message);
      }
      if (!open && effect === 'settles') {
        const message = 'a settle may be decided with no action open';
        refuse('bad_settle', `${at}/settle`, message);
      }
    }
    if (!open || settled.has(state)) continue;
    refuse(
      'bad_settle',
      `/machine/states/${state}`,
      'an action may be open here, and no deadline or person leads to a settle'
    );
  }
};

/** Follows the machine without reading its conditions. */
export const flowProblems = (kind: Kind): KindProblem[] => {
  const human = humanEvents(kind);
  const steps = new Map(
    Object.keys(kind.machine.states).map((state) => {
      return [state, stepsOf({ kind, human, state })];
    })
  );
  const all = [...steps.values()].flat();
  const positions = reach({ initial: kind.machine.initial, steps });
  const problems: KindProblem[] = [];
  const refuse: Refuse = (code, at, message) => {
    problems.push({ code, at, message });
  };
  refuseExits(kind, steps, refuse);
  refuseActions({ kind, human, steps: all }, refuse);
  refuseOpen({ positions, steps }, refuse);
  return problems;
};
