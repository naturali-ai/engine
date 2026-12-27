import { readsRoot } from '../expr/reads';
import { isJsonObject } from '../json';
import { compileSchema } from '../schema';
import { effectOf, handlerIn, own, statusesOf } from './machine';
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
  /** Taken by the deadline or by a person, whatever the evidence says. */
  assured: boolean;
  /** Taken with nobody sending it: by evidence, the deadline or the clock. */
  isUnasked: boolean;
  waits: boolean;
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

/** Whether bad evidence could stop what the event decides in this state. */
const readsEvidence = (args: {
  kind: Kind;
  state: string;
  event: string;
}): boolean => {
  const { needs, rows = [] } = handlerIn(args)?.handler ?? {};
  const read = rows.flatMap(({ when, set, action }) => {
    return [when, ...Object.values(set ?? {}), ...Object.values(action ?? {})];
  });
  return (
    !!needs?.length ||
    read.some((expression) => {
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
  const assured = human.has(event) && !readsEvidence({ kind, state, event });
  const step = (place: string, outcome: Outcome, effect: Effect): Step => {
    return {
      at: `${at}/${place}`,
      event,
      from: state,
      to: outcome.to ?? state,
      effect,
      isStill: outcome.to === state && !!kind.machine.states[state].timeout,
      assured,
      isUnasked: kind.events[event].class === 'clock',
      waits: statusesOf(kind)[outcome.status] === 'waits',
    };
  };
  return [
    ...(handler.on_missing
      ? [step('on_missing', handler.on_missing, 'keeps')]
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
    { to, status }: Exit,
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
      waits: statusesOf(kind)[status] === 'waits',
    };
  };
  return [
    ...(confirm ?? []).map((row, index) => {
      return exit(`confirm/${index}`, row, 'confirms');
    }),
    ...(timeout ? [exit('timeout', timeout, 'keeps')] : []),
    ...Object.keys(kind.events).flatMap((event) => {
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
  const assured = steps.filter((step) => {
    return step.assured;
  });
  for (let size = -1; size !== states.size;) {
    size = states.size;
    for (const { from, to, effect } of assured) {
      if (effect === 'settles' || states.has(to)) states.add(from);
    }
  }
  return states;
};

/**
 * The states whose wait ends: nothing goes on waiting unasked, or a person ends
 * it. Each move starts the deadline again, so a circle of waits ends nowhere.
 */
const endingWaits = (kind: Kind, steps: Steps): Set<string> => {
  const ending = new Set<string>();
  const endsBy = ({ from, to, waits }: Step): boolean => {
    return waits ? ending.has(to) : to !== from;
  };
  const isEnding = (state: string, taken: Step[]): boolean => {
    const { timeout } = kind.machine.states[state];
    const goesOn = taken.some((step) => {
      const isTimed = step.to === state && timeout;
      return step.isUnasked && step.waits && !isTimed && !endsBy(step);
    });
    const isEndedByPerson = taken.some((step) => {
      return step.assured && !step.isUnasked && endsBy(step);
    });
    return !goesOn || isEndedByPerson;
  };
  for (let size = -1; size !== ending.size;) {
    size = ending.size;
    for (const [state, taken] of steps) {
      if (isEnding(state, taken)) ending.add(state);
    }
  }
  return ending;
};

const exitProblems = (kind: Kind, steps: Steps): KindProblem[] => {
  const ending = endingWaits(kind, steps);
  return [...steps].flatMap(([state, taken]) => {
    const problems = taken
      .filter(({ isStill }) => {
        return isStill;
      })
      .map(({ at }): KindProblem => {
        return {
          code: 'no_exit',
          at: `${at}/to`,
          message:
            'an outcome that names its own state neither leaves it nor starts its deadline again',
        };
      });
    if (ending.has(state)) return problems;
    return [
      ...problems,
      {
        code: 'no_exit',
        at: `/machine/states/${state}`,
        message:
          'the clock may wait forever here, and no deadline or person ends it',
      },
    ];
  });
};

const actionProblems = (args: {
  kind: Kind;
  human: Set<string>;
  steps: Step[];
}): KindProblem[] => {
  const { kind, human, steps } = args;
  const settles = new Set(
    Object.keys(kind.events).filter((event) => {
      return human.has(event) && asksOutcome(kind, event);
    })
  );
  return steps.flatMap((step): KindProblem[] => {
    const { timeout } = kind.machine.states[step.to];
    if (step.effect === 'acts' && (step.to === step.from || !timeout)) {
      return [
        {
          code: 'bad_action',
          at: `${step.at}/to`,
          message:
            'an action leads to another state, and that one has a timeout',
        },
      ];
    }
    const { event } = step;
    if (
      event !== undefined &&
      step.effect === 'settles' &&
      !settles.has(event)
    ) {
      return [
        {
          code: 'bad_settle',
          at: `${step.at}/settle`,
          message:
            'only people settle, in an event whose input requires `outcome`, done or cancelled',
        },
      ];
    }
    return [];
  });
};

const openProblems = (args: {
  positions: Position[];
  steps: Steps;
}): KindProblem[] => {
  const settled = settleable([...args.steps.values()].flat());
  return args.positions.flatMap(({ state, open }): KindProblem[] => {
    const wrong = (args.steps.get(state) ?? []).flatMap(
      ({ at, effect }): KindProblem[] => {
        if (open && effect === 'acts') {
          return [
            {
              code: 'bad_action',
              at: `${at}/action`,
              message: 'an action may be decided while another is open',
            },
          ];
        }
        if (!open && effect === 'settles') {
          return [
            {
              code: 'bad_settle',
              at: `${at}/settle`,
              message: 'a settle may be decided with no action open',
            },
          ];
        }
        return [];
      }
    );
    if (!open || settled.has(state)) return wrong;
    return [
      ...wrong,
      {
        code: 'bad_settle',
        at: `/machine/states/${state}`,
        message:
          'an action may be open here, and no deadline or person leads to a settle',
      },
    ];
  });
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
  return [
    ...exitProblems(kind, steps),
    ...actionProblems({ kind, human, steps: all }),
    ...openProblems({ positions, steps }),
  ];
};
