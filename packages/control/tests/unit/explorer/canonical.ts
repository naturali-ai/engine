import { evaluate, type Kind, type Line, type Observation } from 'src/index';

import {
  type Exploring,
  FIRST_GENERATION,
  generationIn,
  JUST_BEFORE,
  mapLeaves,
  NOW,
  type State,
} from './model';
import { refuse, requireModelled } from './modelled';

export const before = (time: string, seconds: number): string => {
  return new Date(Date.parse(time) - seconds * 1000).toISOString();
};

/** No other text of a state is as long and ends so. */
const isTime = (text: string): boolean => {
  return text.length === NOW.length && text.endsWith('Z');
};

/** Seconds after which no deadline and no age tells one time from another. */
const horizonOf = <W>({ kind, config, slack }: Exploring<W>): number => {
  const deadlines = Object.values(kind.machine.states).map(({ timeout }) => {
    if (!timeout) return 0;
    return Number(evaluate({ expression: timeout.after, scope: { config } }));
  });
  const ages = kind.inputs.map(({ max_age }) => {
    return max_age ?? 0;
  });
  return Math.max(...deadlines, ...ages) + slack + 2;
};

/** Anchors only move forward: what came before one stays before it. */
const isPast = (args: {
  reading: Observation;
  anchor: NonNullable<Line['last_settle']>;
  isSettle: boolean;
}): boolean => {
  const { reading, anchor, isSettle } = args;
  const { evaluated_at, seen } = anchor;
  return (
    reading.stream_seq <= (seen[reading.stream_id] ?? 0) ||
    reading.recorded_at < evaluated_at ||
    (isSettle && reading.observed_at < evaluated_at)
  );
};

/** No input will ever read it again. */
const isDead = (
  kind: Kind,
  { last_action, last_settle }: Pick<Line, 'last_action' | 'last_settle'>,
  reading: Observation
): boolean => {
  const cause = `line:line_1:${last_action?.generation}`;
  return kind.inputs.every(({ observation, after, causation }) => {
    if (observation.name !== reading.name) return true;
    if (causation && reading.causation !== cause) return true;
    const isSettle = after === 'last_settle';
    const anchor = isSettle ? last_settle : last_action;
    if (after === 'line_opened' || !anchor) return false;
    return isPast({ reading, anchor, isSettle });
  });
};

/** What the step answers for it no longer has a value. */
const isSpent = (kind: Kind, reading: Observation): boolean => {
  return (
    reading.withdrawn_by !== null ||
    kind.inputs.every(({ observation, max_age }) => {
      return (
        observation.name !== reading.name ||
        (max_age !== undefined && reading.recorded_at <= before(NOW, max_age))
      );
    })
  );
};

const readable = <W>(kind: Kind, state: State<W>): Observation[] => {
  return state.readings
    .filter((reading) => {
      return !isDead(kind, state.line, reading);
    })
    .map((reading) => {
      return isSpent(kind, reading) ? { ...reading, value: null } : reading;
    });
};

/** Only which readings came after an anchor matters, so it goes to the first. */
const placeAnchor = (
  anchor: Line['last_settle'],
  readings: Observation[]
): Line['last_settle'] => {
  if (!anchor) return null;
  const { evaluated_at, seen } = anchor;
  const latest = evaluated_at < NOW ? JUST_BEFORE : NOW;
  const [first = latest] = readings
    .map(({ recorded_at }) => {
      return recorded_at;
    })
    .filter((time) => {
      return time >= evaluated_at && time < latest;
    })
    .sort();
  const places = Object.entries(seen).map(([stream, last]) => {
    const earlier = readings.filter(({ stream_id, stream_seq }) => {
      return stream_id === stream && stream_seq <= last;
    });
    return [stream, earlier.length];
  });
  return { ...anchor, evaluated_at: first, seen: Object.fromEntries(places) };
};

const renumber = (readings: Observation[]): Observation[] => {
  const counts = new Map<string, number>();
  return readings.map((reading) => {
    const { stream_id } = reading;
    const stream_seq = (counts.get(stream_id) ?? 0) + 1;
    counts.set(stream_id, stream_seq);
    const observation_id = `${stream_id}:${stream_seq}`;
    return { ...reading, stream_seq, observation_id };
  });
};

const generationsOf = (value: unknown): number[] => {
  const found: number[] = [];
  mapLeaves(value, (leaf) => {
    const generation = generationIn(leaf);
    if (generation !== null) found.push(generation);
    return leaf;
  });
  return found;
};

/** One in a key or inside a text would keep its number, and match another. */
const requireInSight = <W>(state: State<W>): void => {
  const { world, pending, readings, line } = state;
  const held = [world, pending, readings, line.memory];
  const written = JSON.stringify(held).match(/\d+/g) ?? [];
  const { length } = written.filter((digits) => {
    return Number(digits) > FIRST_GENERATION;
  });
  if (length !== generationsOf(held).length) {
    refuse('a generation in a key or in a text');
  }
};

/** Generations are only told apart, and the last is the greatest. */
const rankGenerations = <W>(state: State<W>): Map<number, number> => {
  requireInSight(state);
  const order = [...new Set(generationsOf(state))].sort((left, right) => {
    return left - right;
  });
  return new Map(
    order.map((generation, index) => {
      return [generation, FIRST_GENERATION + index + 1];
    })
  );
};

/**
 * The same state for every two that the rule and the world cannot tell apart, so
 * that they are finite in number.
 */
export const canonicalOf = <W>(exploring: Exploring<W>) => {
  const { kind } = exploring;
  requireModelled(exploring);
  const oldest = before(NOW, horizonOf(exploring));
  const readsActions = kind.inputs.some(({ after, causation }) => {
    return after === 'last_action' || causation;
  });

  const reduce = (state: State<W>): State<W> => {
    const { line, next_wake_at } = state;
    const { memory } = line;
    const readings = readable(kind, state);
    const settle = placeAnchor(line.last_settle, readings);
    const isTimed = kind.machine.states[memory.state].timeout;
    return {
      ...state,
      readings: renumber(readings),
      next_wake_at:
        next_wake_at !== null && next_wake_at < NOW ? NOW : next_wake_at,
      line: {
        ...line,
        generation: 0,
        memory: { ...memory, entered_at: isTimed ? memory.entered_at : oldest },
        last_action: readsActions
          ? placeAnchor(line.last_action, readings)
          : null,
        last_settle: settle && { ...settle, generation: 0 },
      },
    };
  };

  return (state: State<W>): State<W> => {
    const settled = state.line.last_settle?.evaluated_at ?? '';
    const reduced = reduce(state);
    const ranks = rankGenerations(reduced);
    if (Math.max(0, ...ranks.keys()) > state.line.generation) {
      refuse('a quantity as large as a generation');
    }
    const canonical = mapLeaves(reduced, (leaf, key) => {
      const rank = ranks.get(generationIn(leaf) ?? 0);
      if (rank) return typeof leaf === 'number' ? rank : `line:line_1:${rank}`;
      if (typeof leaf !== 'string') return leaf;
      if (key === 'observed_at') return leaf >= settled ? JUST_BEFORE : oldest;
      return isTime(leaf) && leaf < oldest ? oldest : leaf;
    });
    const generation = FIRST_GENERATION + ranks.size;
    return { ...canonical, line: { ...canonical.line, generation } };
  };
};

const EARLIER = new Map<string, string>();

/** The state a second later. */
export const age = <W>(state: State<W>): State<W> => {
  return mapLeaves(state, (leaf) => {
    if (typeof leaf !== 'string' || !isTime(leaf)) return leaf;
    const earlier = EARLIER.get(leaf) ?? before(leaf, 1);
    EARLIER.set(leaf, earlier);
    return earlier;
  });
};
