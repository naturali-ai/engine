import { isJsonObject } from '../json';
import { compileSchema } from '../schema';
import { handlerIn, own } from './machine';
import type { KindProblem } from './problem';
import type { Kind, Outcome, Row } from './types';

/** One way a state decides, and what it does to the open action. */
type Step = {
  at: string;
  /** `undefined` for evidence and the deadline, which no handler decides. */
  event?: string;
  from: string;
  to: string;
  effect: 'acts' | 'confirms' | 'keeps' | 'settles';
  /** Taken by the deadline or by a person: it needs no evidence to arrive. */
  assured: boolean;
  /** The clock takes it and answers WAIT. */
  waits: boolean;
};

type Position = { state: string; open: boolean };

const isHuman = (kind: Kind, event: string): boolean => {
  const senders = Object.values(kind.roles).filter((role) => {
    return role.events?.includes(event);
  });
  return (
    senders.length > 0 &&
    senders.every(({ principal_kind }) => {
      return principal_kind?.length === 1 && principal_kind[0] === 'human';
    })
  );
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

const effectOf = (row: Row): Step['effect'] => {
  if (row.action) return 'acts';
  return row.settle ? 'settles' : 'keeps';
};

const handlerSteps = (args: {
  kind: Kind;
  state: string;
  event: string;
}): Step[] => {
  const { kind, state, event } = args;
  const placed = handlerIn(args);
  if (!placed) return [];
  const { at, handler } = placed;
  const isClock = kind.events[event].class === 'clock';
  const step = (
    place: string,
    outcome: Pick<Outcome, 'status' | 'to'>,
    effect: Step['effect']
  ): Step => {
    return {
      at: `${at}/${place}`,
      event,
      from: state,
      to: outcome.to ?? state,
      effect,
      assured: isHuman(kind, event) && !handler.needs?.length,
      waits: isClock && outcome.status === 'WAIT',
    };
  };
  return [
    ...(handler.on_missing
      ? [step('on_missing', handler.on_missing, 'keeps')]
      : []),
    ...(handler.refuse ?? []).map((_refusal, index) => {
      return step(`refuse/${index}`, { status: 'WAIT' }, 'keeps');
    }),
    ...handler.rows.map((row, index) => {
      return step(`rows/${index}`, row, effectOf(row));
    }),
  ];
};

const stepsOf = (kind: Kind, state: string): Step[] => {
  const { confirm, timeout } = kind.machine.states[state];
  const at = `/machine/states/${state}`;
  const exits = Object.entries(confirm ?? {}).flatMap(([event, rows]) => {
    return rows.map(({ to, status }, index): Step => {
      return {
        at: `${at}/confirm/${event}/${index}`,
        from: state,
        to,
        effect: 'confirms',
        assured: false,
        waits: kind.events[event].class === 'clock' && status === 'WAIT',
      };
    });
  });
  const deadline: Step[] = timeout
    ? [
        {
          at: `${at}/timeout`,
          from: state,
          to: timeout.to,
          effect: 'keeps',
          assured: true,
          waits: timeout.status === 'WAIT',
        },
      ]
    : [];
  return [
    ...exits,
    ...deadline,
    ...Object.keys(kind.events).flatMap((event) => {
      return handlerSteps({ kind, state, event });
    }),
  ];
};

const isOpenAfter = (position: Position, { effect }: Step): boolean => {
  if (effect === 'keeps') return position.open;
  return effect === 'acts';
};

/** Every state the machine may be in, with and without an open action. */
const reach = (args: {
  initial: string;
  steps: Map<string, Step[]>;
}): Position[] => {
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
 * The states from where the clock may wait forever. A deadline ends the wait of
 * a state that stays, and starts again when a wait moves to another.
 */
const waitingForever = (kind: Kind, steps: Step[]): Set<string> => {
  const states = new Set(Object.keys(kind.machine.states));
  for (const { assured, event, from, to } of steps) {
    if (assured && event !== undefined && to !== from) states.delete(from);
  }
  const waits = steps.filter(({ from, to, waits }) => {
    return waits && (to !== from || !kind.machine.states[from].timeout);
  });
  for (let size = -1; size !== states.size;) {
    size = states.size;
    for (const state of states) {
      const goesOn = waits.some(({ from, to }) => {
        return from === state && states.has(to);
      });
      if (!goesOn) states.delete(state);
    }
  }
  return states;
};

const exitProblems = (kind: Kind, steps: Step[]): KindProblem[] => {
  const stays = steps
    .filter((step) => {
      return step.event === undefined && step.from === step.to;
    })
    .map(({ at }): KindProblem => {
      return {
        code: 'no_exit',
        at: `${at}/to`,
        message: 'evidence and a deadline lead to another state',
      };
    });
  const stuck = [...waitingForever(kind, steps)].map((state): KindProblem => {
    return {
      code: 'no_exit',
      at: `/machine/states/${state}`,
      message:
        'the clock may answer WAIT forever here, and no deadline or person ends it',
    };
  });
  return [...stays, ...stuck];
};

const actionProblems = (kind: Kind, steps: Step[]): KindProblem[] => {
  const settles = new Set(
    Object.keys(kind.events).filter((event) => {
      return isHuman(kind, event) && asksOutcome(kind, event);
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
  steps: Map<string, Step[]>;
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
  const steps = new Map(
    Object.keys(kind.machine.states).map((state) => {
      return [state, stepsOf(kind, state)];
    })
  );
  const all = [...steps.values()].flat();
  const positions = reach({ initial: kind.machine.initial, steps });
  return [
    ...exitProblems(kind, all),
    ...actionProblems(kind, all),
    ...openProblems({ positions, steps }),
  ];
};
