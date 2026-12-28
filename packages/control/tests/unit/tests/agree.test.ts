import { audit, type JsonValue, type Observation } from 'src/index';
import type { SupervisionEvent } from 'src/supervision/types';

import { erasures, historyOf } from '../fixtures/history';
import { FOUR_EYES_CONFIG, RESTOCK_CONFIG } from '../fixtures/kinds';
import {
  at,
  fourEyes,
  level,
  reading,
  restock,
  sent,
  tick,
  withdrawal,
} from '../fixtures/supervision';

type History = Parameters<typeof historyOf>[0];
type Move = History['moves'][number];

/** What nothing decides, by the place it goes and what is put there. */
const WRONG: [string, JsonValue | undefined][] = [
  ['event/principal/note', 'x'],
  ['event/principal/identity', undefined],
  ['event/principal/acts_for', undefined],
  ['event/principal/kind', 'alien'],
  ['event/note', 1],
  ['event/type', 'other'],
  ['event/id', '\u0000'],
  ['event/input', { other: 1 }],
  ['seen/stream_m', -1],
  ['seen/stream_m', 1.5],
  ['readings/0/stream_seq', 0],
  ['readings/0/stream_seq', 1.5],
  ['readings/0/note', 1],
  ['readings/0/causation', undefined],
  ['readings/0/withdrawn_by', withdrawal(1)],
  ['readings/0/redacted', undefined],
  ['readings/0/observer/note', 'x'],
  ['readings/0/observer/identity', undefined],
  ['readings/0/observer/kind', 'alien'],
  ['readings/0/valid_until', '2026'],
  ['readings/0/recorded_at', 'x'],
  ['stop', {}],
  ['stop', { id: 's', note: 1 }],
  ['now', at(-1)],
  ['now', '2026-01-01'],
];

/** What is odd, and decided all the same. */
const ODD: [string, JsonValue | undefined][] = [
  ['event/cause', { by: ['x', null] }],
  ['event/principal/acts_for', { id: 'z' }],
  ['event/principal/id', 'eve'],
  ['seen/other', 0],
  ['readings/0/value', 'text'],
  ['readings/0/value', null],
  ['readings/0/subject', 'other'],
  ['readings/0/revision', 'r1'],
  ['readings/0/withdrawn_by', withdrawal(2)],
  ['readings/0/redacted', true],
  ['readings/0/valid_until', at(3)],
  ['readings/0/observed_at', at(900)],
  ['stop', { id: 'stop_1' }],
];

const edited = (move: Move, [place, value]: (typeof WRONG)[number]): Move => {
  const copy = JSON.parse(JSON.stringify(move));
  const steps = place.split('/');
  const last = steps.pop() ?? '';
  let holder = copy;
  for (const step of steps) holder = holder[step];
  if (value === undefined) delete holder[last];
  else holder[last] = value;
  return copy;
};

/** The same numbers in every run. */
const randomOf = (seed: number) => {
  let state = seed;
  return <T>(items: T[]): T => {
    state = (state * 48_271) % 2_147_483_647;
    return items[state % items.length];
  };
};

type World = Pick<History, 'config' | 'kind'> & {
  events: SupervisionEvent[];
  readingAt: (seconds: number, seq: number) => Observation;
};

const RESTOCK: World = {
  kind: restock,
  config: RESTOCK_CONFIG,
  events: [
    tick,
    tick,
    sent('settle', { outcome: 'done', note: 'x' }, 'r'),
    sent('resolve', { note: 'x' }, 'r'),
    sent('resolve', { note: 'x' }, 'eve'),
    sent('close', null, 'p'),
  ],
  readingAt: (seconds: number, seq: number) => {
    return level(seconds, seconds % 13, seq);
  },
};

const FOUR_EYES: World = {
  kind: fourEyes,
  config: { ...FOUR_EYES_CONFIG, n: 1 },
  events: [
    tick,
    sent('propose', { change: 'a' }, 'ana'),
    sent('approve', { proposal: 1 }, 'bia'),
    sent('approve', { proposal: 1 }, 'eve'),
    sent('settle', { outcome: 'done' }, 'bia'),
    sent('close', null, 'p'),
  ],
  readingAt: (seconds: number, seq: number) => {
    return reading({
      recorded_at: at(seconds),
      stream_seq: seq,
      name: 'change.applied',
      subject: 'repo:1',
      // Of the decision before, if every event was taken.
      causation: `supervision:sup_1:${seq - 1}`,
    });
  },
};

const historyWith = ({ kind, config }: World, moves: Move[]) => {
  try {
    return historyOf({ kind, config, moves });
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
};

/** A supervision that asked for more than it took, and what it took. */
const drawn = (world: World, seed: number) => {
  const pick = randomOf(seed);
  const moves: Move[] = [];
  let [seconds, taken] = [0, 0];
  for (let turn = 1; turn <= 8; turn += 1) {
    seconds += pick([0, 1, 30, 700, 3700]);
    const honest: Move = {
      now: at(seconds),
      event: pick(world.events),
      readings: [world.readingAt(seconds, turn)],
      seen: { stream_m: turn },
    };
    const edit = pick([null, ...ODD, ...WRONG]);
    const move = edit ? edited(honest, edit) : honest;
    if (!historyWith(world, [...moves, move])) continue;
    moves.push(move);
    taken += 1;
  }
  return { history: historyWith(world, moves), taken };
};

describe.each([
  ['restock', RESTOCK],
  ['four-eyes', FOUR_EYES],
])('what a step of %s accepts', (_, world) => {
  test('is what the audit verifies, whatever was asked', async () => {
    let decisions = 0;
    for (let seed = 1; seed <= 12; seed += 1) {
      const { history, taken } = drawn(world, seed);
      if (!history) throw new Error('a history was taken and then refused');
      decisions += taken;
      const { diverged } = await audit(JSON.parse(JSON.stringify(history)));
      expect({ seed, diverged }).toEqual({ seed, diverged: null });
      for (const erased of erasures(history)) {
        const verdict = await audit(erased);
        expect({ seed, ...verdict }).toMatchObject({ seed, diverged: null });
      }
    }
    expect(decisions).toBeGreaterThan(24);
  }, 60_000);
});

describe('what a step refuses', () => {
  const honest: Move = {
    now: at(1),
    event: tick,
    readings: [level(1, 9)],
    seen: { stream_m: 1 },
  };

  test.each(WRONG)('is %s: %j', (...edit) => {
    expect(historyWith(RESTOCK, [honest])).not.toBeNull();
    expect(historyWith(RESTOCK, [edited(honest, edit)])).toBeNull();
  });
});
