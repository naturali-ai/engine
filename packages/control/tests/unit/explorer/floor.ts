import type { JsonObject, Memory } from 'src/index';

import { bind } from '../fixtures/kinds';
import { sent } from '../fixtures/supervision';
import { areTwoAlive, byExecutor, type Flying } from './flight';
import { JUST_BEFORE, type Move, type World } from './model';
import { type Edit, edited } from './samples';

type Main = Flying & {
  score: number;
  /** A measure that was taken, and is not recorded yet. */
  taken: { score: number; observed_at: string } | null;
  /** Corrections that landed, and are not measured yet. */
  landed: string[];
  /** The floor of the supervision, as the last decision left it. */
  floor: number;
  /** Corrections asked for since the indicator was well. */
  asked: number;
  wrong: string | null;
};

const BEST = 2;

const land = (main: Main, { cause }: JsonObject): Main => {
  const landed = [...main.landed, String(cause)].slice(-1);
  return { ...main, landed, score: Math.min(main.score + 1, BEST) };
};

const onMain = (main: Main): Move<Main>[] => {
  const { score } = main;
  return [
    ...(score > 1
      ? [{ label: 'the score falls', world: { ...main, score: score - 1 } }]
      : []),
    ...(score < BEST
      ? [{ label: 'the score rises', world: { ...main, score: score + 1 } }]
      : []),
  ];
};

const byMeter = (main: Main): Move<Main>[] => {
  const { score, taken, landed } = main;
  const measured = { stream_id: 'meter', name: 'indicator.score' };
  if (!taken) {
    const world = { ...main, taken: { score, observed_at: JUST_BEFORE } };
    return [
      { label: `measures ${score}`, world },
      ...landed.map((causation) => {
        return {
          label: `measures the correction: ${score}`,
          world: { ...main, landed: [] },
          observes: { ...measured, value: { score }, causation },
        };
      }),
    ];
  }
  return [
    {
      label: `records ${taken.score}`,
      world: { ...main, taken: null },
      observes: {
        ...measured,
        value: { score: taken.score },
        observed_at: taken.observed_at,
      },
    },
  ];
};

const byOwner = (main: Main, { state }: Memory): Move<Main>[] => {
  const note = 'n';
  const settles = {
    label: 'settles',
    world: { ...main, flying: [] },
    sends: sent('settle', { outcome: 'cancelled', note }, 'r'),
  };
  return [
    { label: 'resolves', sends: sent('resolve', { note }, 'r') },
    { label: 'lowers', sends: sent('lower', { floor: 1, note }, 'r') },
    ...(state === 'review_fix' ? [settles] : []),
  ];
};

const LIMIT = 1;

const faultOf = (args: {
  world: Main;
  floor: number;
  asked: number;
  isLowered: boolean;
}): string | null => {
  const { world, floor, asked, isLowered } = args;
  if (isLowered && floor !== 1) return 'what a person lowers does not fall';
  if (!isLowered && floor < world.floor) {
    return 'the floor falls, and nobody lowered it';
  }
  return asked > LIMIT ? 'asks for one correction too many' : null;
};

const floorWorld: World<Main> = {
  initial: {
    flying: [],
    score: 2,
    landed: [],
    taken: null,
    floor: 0,
    asked: 0,
    wrong: null,
  },
  moves: ({ world, memory, pending }) => {
    const cause = `supervision:sup_1:${memory.open_action}`;
    const action = pending && { ...pending, cause };
    return [
      ...byExecutor({ world, pending: action, land }),
      ...onMain(world),
      ...byMeter(world),
      ...byOwner(world, memory),
    ];
  },
  follow: ({ world, result }) => {
    const { reason } = result.record.decision;
    const floor = Number(result.supervision.memory.floor);
    const isLowered = reason === 'lowered';
    const told = result.action;
    const isMistold =
      told &&
      (told.floor !== Math.max(floor, 1) || !(Number(told.score) < told.floor));
    const isWell = ['at_floor', 'lowered', 'raised', 'resolved'];
    const before = isWell.includes(reason) ? 0 : world.asked;
    const asked = before + (result.action ? 1 : 0);
    return {
      ...world,
      floor,
      asked,
      wrong:
        faultOf({ world, floor, asked, isLowered }) ??
        (isMistold ? 'asks for another correction' : null),
    };
  },
  broken: ({ world, pending }) => {
    return areTwoAlive(world, pending) ? 'two corrections alive' : world.wrong;
  },
};

export const floorOnBranch = ({ set, remove }: Edit = {}) => {
  const ages = { '/inputs/0/max_age': 2 };
  return {
    kind: edited('floor-on-branch', { set: { ...ages, ...set }, remove }),
    config: {
      subject: 'repo:1',
      floor: 1,
      limit: LIMIT,
      fix_within: 1,
      max_silence: 1,
      roles: {
        meter: bind('m', 'service'),
        fixer: bind('x', 'agent'),
        owner: bind('r'),
        provisioner: bind('p'),
      },
    },
    world: floorWorld,
    slack: 1,
  };
};
