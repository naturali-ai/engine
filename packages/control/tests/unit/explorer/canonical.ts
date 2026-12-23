import type { JsonValue, Kind, Line, Observation } from 'src/index';

import { type Exploring, mapLeaves, type State } from './model';

/** The time never moves: what is in the past moves away from it. */
export const NOW = '2026-01-01T10:00:00.000Z';

export const JUST_BEFORE = '2026-01-01T09:59:59.999Z';

const CAUSATION = /^line:line_1:(\d+)$/;

export const before = (time: string, seconds: number): string => {
  return new Date(Date.parse(time) - seconds * 1000).toISOString();
};

/** No other text of a state is as long and ends so. */
const isTime = (text: string): boolean => {
  return text.length === NOW.length && text.endsWith('Z');
};

/** The keys of the memory that a row sets to the generation. */
const generationKeys = (kind: Kind): string[] => {
  const keys: string[] = [];
  JSON.stringify(kind.machine, (_, node) => {
    for (const [key, value] of Object.entries(node?.set ?? {})) {
      if (JSON.stringify(value) === '{"var":"generation"}') keys.push(key);
    }
    return node;
  });
  return keys;
};

/** Refuses what the reduction would change, instead of answering for it. */
const requireModelled = (kind: Kind): void => {
  const text = JSON.stringify([kind.machine, kind.inputs]);
  const sets = generationKeys(kind).length;
  const isModelled =
    text.split('{"var":"generation"}').length - 1 === sets &&
    !/"var":"inputs\.[^"]*(observed_at|recorded_at|deadline|observation_id)/.test(
      text
    ) &&
    !text.includes('"age_from":"observed"');
  if (!isModelled) throw new Error('the explorer cannot reduce this kind');
};

/** Seconds after which no constant tells one time from another. */
const horizonOf = <W>({ kind, config, slack }: Exploring<W>): number => {
  let most = 0;
  mapLeaves([config, kind.inputs, kind.machine] as JsonValue, (leaf) => {
    if (typeof leaf === 'number') most = Math.max(most, leaf);
    return leaf;
  });
  return most + slack + 2;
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

const generationsIn = (leaf: JsonValue, isGeneration: boolean): number => {
  if (typeof leaf === 'number') return isGeneration ? leaf : 0;
  if (typeof leaf !== 'string') return 0;
  return Number(CAUSATION.exec(leaf)?.[1] ?? 0);
};

/** Generations are only told apart, and the last is the greatest. */
const rankGenerations = <W>(state: State<W>, keys: Set<string>) => {
  const found = new Set([0]);
  mapLeaves(state, (leaf, key) => {
    found.add(generationsIn(leaf, keys.has(key)));
    return leaf;
  });
  const order = [...found].sort((left, right) => {
    return left - right;
  });
  return new Map(
    order.map((generation, rank) => {
      return [generation, rank];
    })
  );
};

/**
 * The same state for every two that the rule and the world cannot tell apart, so
 * that they are finite in number.
 */
export const canonicalOf = <W>(exploring: Exploring<W>) => {
  const { kind } = exploring;
  requireModelled(kind);
  const oldest = before(NOW, horizonOf(exploring));
  const readsEntry = JSON.stringify(kind.machine).includes('memory.entered_at');
  const readsActions = kind.inputs.some(({ after, causation }) => {
    return after === 'last_action' || causation;
  });
  const keys = new Set(['generation', 'open_action', ...generationKeys(kind)]);

  const reduce = (state: State<W>): State<W> => {
    const { line, next_wake_at } = state;
    const { memory } = line;
    const readings = readable(kind, state);
    const settle = placeAnchor(line.last_settle, readings);
    const isTimed = readsEntry || kind.machine.states[memory.state].timeout;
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
    const ranks = rankGenerations(reduced, keys);
    const canonical = mapLeaves(reduced, (leaf, key) => {
      const generation = generationsIn(leaf, keys.has(key));
      const rank = ranks.get(generation) ?? 0;
      if (rank > 0)
        return typeof leaf === 'number' ? rank : `line:line_1:${rank}`;
      if (typeof leaf !== 'string') return leaf;
      if (key === 'observed_at') return leaf >= settled ? JUST_BEFORE : oldest;
      return isTime(leaf) && leaf < oldest ? oldest : leaf;
    });
    const generation = ranks.size - 1;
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
