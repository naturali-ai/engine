import {
  evaluate,
  type JsonValue,
  type Kind,
  type Observation,
  type Supervision,
} from 'src/index';

import {
  type Exploring,
  FIRST_GENERATION,
  generationIn,
  JUST_BEFORE,
  mapLeaves,
  NOW,
  type State,
} from './model';
import { requireModelled } from './modelled';
import { reachOf } from './times';
import { refuse } from './uses';

/** A few times are asked for at every state. */
const EARLIER = new Map<number, Map<string, string>>();

export const before = (time: string, seconds: number): string => {
  const known = EARLIER.get(seconds) ?? new Map<string, string>();
  EARLIER.set(seconds, known);
  const earlier =
    known.get(time) ??
    new Date(Date.parse(time) - seconds * 1000).toISOString();
  known.set(time, earlier);
  return earlier;
};

const LONG_AGO = '2000-01-01T00:00:00.000Z';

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
  const reach = reachOf(kind, config);
  return Math.max(...deadlines, ...ages, reach) + slack + 2;
};

/** Anchors only move forward: what came before one stays before it. */
const isPast = (args: {
  reading: Observation;
  anchor: NonNullable<Supervision['last_settle']>;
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
  {
    last_action,
    last_settle,
  }: Pick<Supervision, 'last_action' | 'last_settle'>,
  reading: Observation
): boolean => {
  const cause = `supervision:sup_1:${last_action?.generation}`;
  return kind.inputs.every(({ observation, since, causation }) => {
    if (observation.name !== reading.name) return true;
    if (causation && reading.causation !== cause) return true;
    const isSettle = since === 'last_settle';
    const anchor = isSettle ? last_settle : last_action;
    if (since === 'supervision_opened' || !anchor) return false;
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
        (max_age !== undefined && reading.observed_at <= before(NOW, max_age))
      );
    })
  );
};

const readable = <W>(kind: Kind, state: State<W>): Observation[] => {
  return state.readings
    .filter((reading) => {
      return !isDead(kind, state.supervision, reading);
    })
    .map((reading) => {
      return isSpent(kind, reading) ? { ...reading, value: null } : reading;
    });
};

/**
 * Only what came after an anchor matters, so it goes to the first time that it
 * is compared with.
 */
const placeAnchor = (
  anchor: Supervision['last_settle'],
  readings: Observation[],
  observed: string[] = []
): Supervision['last_settle'] => {
  if (!anchor) return null;
  const { evaluated_at, seen } = anchor;
  const latest = evaluated_at < NOW ? JUST_BEFORE : NOW;
  const recorded = readings.map(({ recorded_at }) => {
    return recorded_at;
  });
  const [first = latest] = [...recorded, ...observed]
    .filter((time) => {
      return time >= evaluated_at && time < latest;
    })
    .sort();
  const places = Object.entries(seen).flatMap(([stream, last]) => {
    const earlier = readings.filter(({ stream_id, stream_seq }) => {
      return stream_id === stream && stream_seq <= last;
    });
    return earlier.length > 0 ? [[stream, earlier.length]] : [];
  });
  return { ...anchor, evaluated_at: first, seen: Object.fromEntries(places) };
};

/** What withdrew a reading goes after every reading of its stream. */
const renumber = (readings: Observation[]): Observation[] => {
  const counts = new Map<string, number>();
  const inOrder = [...readings].sort((left, right) => {
    return left.stream_id === right.stream_id
      ? left.stream_seq - right.stream_seq
      : left.stream_id.localeCompare(right.stream_id);
  });
  const numbered = inOrder.map((reading) => {
    const { stream_id } = reading;
    const stream_seq = (counts.get(stream_id) ?? 0) + 1;
    counts.set(stream_id, stream_seq);
    const observation_id = `${stream_id}:${stream_seq}`;
    return { ...reading, stream_seq, observation_id };
  });
  return numbered.map((reading) => {
    const { stream_id, withdrawn_by } = reading;
    if (!withdrawn_by) return reading;
    const stream_seq = (counts.get(stream_id) ?? 0) + 1;
    return { ...reading, withdrawn_by: { ...withdrawn_by, stream_seq } };
  });
};

const { values } = Object;

/** Every generation that is a leaf, whatever its key. */
const generationsOf = (value: unknown): number[] => {
  if (typeof value !== 'object' || value === null) {
    const generation = generationIn(value as JsonValue);
    return generation === null ? [] : [generation];
  }
  const found: number[] = [];
  for (const item of values(value)) found.push(...generationsOf(item));
  return found;
};

/** One in a key or inside a text would keep its number, and match another. */
const requireInSight = (held: unknown[], found: number[]): void => {
  const written = JSON.stringify(held).match(/\d{13,}/g) ?? [];
  const { length } = written.filter((digits) => {
    return Number(digits) > FIRST_GENERATION;
  });
  if (length !== found.length) {
    refuse('a generation in a key or in a text');
  }
};

/** Generations are only told apart, and the last is the greatest. */
const rankGenerations = <W>(state: State<W>): Map<number, number> => {
  const { world, pending, readings, supervision } = state;
  const held = [world, pending, readings, supervision.memory];
  const found = generationsOf(held);
  requireInSight(held, found);
  const all = new Set([...found, ...generationsOf(supervision.last_action)]);
  const order = [...all].sort((left, right) => {
    return left - right;
  });
  return new Map(
    order.map((generation, index) => {
      return [generation, FIRST_GENERATION + index + 1];
    })
  );
};

/** Whether some input counts from there. */
const readsSince = (
  { inputs }: Kind,
  anchor: 'last_action' | 'last_settle'
): boolean => {
  return inputs.some(({ since, causation }) => {
    return since === anchor || (causation && anchor === 'last_action');
  });
};

/** Whether some input reads it only if it came after an anchor. */
const isAnchored = (kind: Kind, { name }: Observation): boolean => {
  return kind.inputs.some(({ observation, since }) => {
    return observation.name === name && since !== 'supervision_opened';
  });
};

/**
 * When it was recorded only tells what came before an anchor from what came
 * after. One of this instant may still come before an anchor of this instant.
 */
const placeRecorded = (args: {
  kind: Kind;
  readings: Observation[];
  anchors: Supervision['last_settle'][];
  oldest: string;
}): Observation[] => {
  const { kind, readings, anchors, oldest } = args;
  const times = anchors.flatMap((anchor) => {
    return anchor ? [anchor.evaluated_at] : [];
  });
  const [first = NOW, last = first] = times.sort();
  return readings.map((reading) => {
    const { recorded_at } = reading;
    if (!isAnchored(kind, reading)) return { ...reading, recorded_at: oldest };
    if (recorded_at === NOW) return reading;
    if (recorded_at >= last) return { ...reading, recorded_at: JUST_BEFORE };
    return recorded_at < first ? { ...reading, recorded_at: oldest } : reading;
  });
};

const longestOf = (inputs: Kind['inputs']): number => {
  return Math.max(
    0,
    ...inputs.map(({ max_age }) => {
      return max_age ?? 0;
    })
  );
};

/**
 * Once too old for every input that reads it, how old it is tells nothing: it
 * goes to the last time that is as old, or before a settle it did not follow.
 */
const placeObserved = (args: {
  time: string;
  longest: number;
  settled: string;
}): string => {
  const { time, longest, settled } = args;
  const last = longest === 0 ? JUST_BEFORE : before(NOW, longest);
  if (time > last) return time;
  return time < settled ? LONG_AGO : last;
};

/** When each measure was taken: those recorded, and those the world holds. */
const observedIn = (held: unknown): string[] => {
  const times: string[] = [];
  mapLeaves(held, (leaf, key) => {
    if (key === 'observed_at') times.push(String(leaf));
    return leaf;
  });
  return times;
};

/**
 * The same state for every two that the rule and the world cannot tell apart,
 * so that they are finite in number.
 */
export const canonicalOf = <W>(exploring: Exploring<W>) => {
  const { kind } = exploring;
  requireModelled(exploring);
  const oldest = before(NOW, horizonOf(exploring));
  const readsActions = readsSince(kind, 'last_action');
  const readsSettles = readsSince(kind, 'last_settle');
  // The world names no input, so what it holds keeps the longest age.
  const longest = longestOf(kind.inputs);

  const reduce = (state: State<W>): State<W> => {
    const { supervision, next_wake_at } = state;
    const { memory } = supervision;
    const last_action = readsActions ? supervision.last_action : null;
    const last_settle = readsSettles ? supervision.last_settle : null;
    const settled = last_settle?.evaluated_at ?? '';
    const readings = placeRecorded({
      kind,
      readings: readable(kind, state),
      anchors: [last_action, last_settle],
      oldest,
    }).map((reading) => {
      const readers = kind.inputs.filter(({ observation }) => {
        return observation.name === reading.name;
      });
      const observed_at = placeObserved({
        time: reading.observed_at,
        longest: longestOf(readers),
        settled,
      });
      return { ...reading, observed_at };
    });
    const anchored = readings.filter((reading) => {
      return isAnchored(kind, reading);
    });
    const measured = longest > 0 ? observedIn([readings, state.world]) : [];
    const settle = placeAnchor(last_settle, anchored, measured);
    const isTimed = kind.machine.states[memory.state].timeout;
    return {
      ...state,
      readings: renumber(readings),
      next_wake_at:
        next_wake_at !== null && next_wake_at < NOW ? NOW : next_wake_at,
      supervision: {
        ...supervision,
        generation: 0,
        evaluated_at: oldest,
        memory: { ...memory, entered_at: isTimed ? memory.entered_at : oldest },
        last_action: placeAnchor(last_action, anchored),
        last_settle: settle && { ...settle, generation: 0 },
      },
    };
  };

  return (state: State<W>): State<W> => {
    const { last_settle } = state.supervision;
    const settled = (readsSettles && last_settle?.evaluated_at) || '';
    const reduced = reduce(state);
    const ranks = rankGenerations(reduced);
    if (Math.max(0, ...ranks.keys()) > state.supervision.generation) {
      refuse('a quantity as large as a generation');
    }
    const canonical = mapLeaves(reduced, (leaf, key) => {
      const rank = ranks.get(generationIn(leaf) ?? 0);
      if (rank)
        return typeof leaf === 'number' ? rank : `supervision:sup_1:${rank}`;
      if (typeof leaf !== 'string') return leaf;
      if (key === 'observed_at' && isTime(leaf)) {
        return placeObserved({ time: leaf, longest, settled });
      }
      return isTime(leaf) && leaf < oldest ? oldest : leaf;
    });
    const generation = FIRST_GENERATION + ranks.size;
    return {
      ...canonical,
      supervision: { ...canonical.supervision, generation },
    };
  };
};

/** The state a second later. */
export const age = <W>(state: State<W>): State<W> => {
  return mapLeaves(state, (leaf) => {
    if (typeof leaf !== 'string' || !isTime(leaf)) return leaf;
    return before(leaf, 1);
  });
};
