import type { JsonObject, Memory, StepResult } from 'src/index';

import { bind } from '../fixtures/kinds';
import { sent, tick } from '../fixtures/supervision';
import { budgetAfter } from './budget';
import { areTwoAlive, byExecutor, type Flying, grounded } from './flight';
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

/** Two apart, so that no floor but the one measured passes for it. */
const [POOR, GOOD] = [1, 3];

const land = (main: Main, { cause }: JsonObject): Main => {
  const landed = [...main.landed, String(cause)].slice(-1);
  return { ...main, landed, score: GOOD };
};

const onMain = (main: Main): Move<Main>[] => {
  const { score } = main;
  return [
    score === GOOD
      ? { label: 'the score falls', world: { ...main, score: POOR } }
      : { label: 'the score rises', world: { ...main, score: GOOD } },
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
    sends: sent('settle', { outcome: 'cancelled', note }, 'r'),
  };
  return [
    { label: 'resolves', sends: sent('resolve', { note }, 'r') },
    { label: 'lowers', sends: sent('lower', { floor: 1, note }, 'r') },
    ...(state === 'review_fix' ? [settles] : []),
  ];
};

/** The floor of the config, which holds until a measure raises it. */
const FIRST = 1;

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

/** The clock leaves the correction open, though it was measured. */
const isIdle = ({ record }: StepResult): boolean => {
  const { state_from, state_to } = record.decision;
  const isMeasured = record.inputs.some(({ name, status }) => {
    return name === 'remeasured' && status === 'ok';
  });
  const isOpen = [state_from, state_to].every((state) => {
    return ['fixing', 'review_fix'].includes(state);
  });
  return isMeasured && isOpen;
};

/** What is wrong with what the supervision makes of the last measure. */
const misjudgedIn = (
  { action, record, supervision }: StepResult,
  score: number
): string | null => {
  const { reason } = record.decision;
  const floor = Number(supervision.memory.floor);
  const held = Math.max(floor, FIRST);
  if (reason === 'raised' && floor !== score) {
    return 'the floor is not what was measured';
  }
  // An action asks to correct what is below, whatever its reason.
  const isBelow =
    action !== null || ['attempts_exhausted', 'insufficient'].includes(reason);
  if ((isBelow || reason === 'fixed') && isBelow !== score < held) {
    return 'misjudges what was measured';
  }
  const isTold = !action || (action.floor === held && action.score === score);
  return isTold ? null : 'asks for another correction';
};

const floorWorld: World<Main> = {
  initial: {
    flying: [],
    score: GOOD,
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
  follow: ({ world, event, result, readings }) => {
    const { reason } = result.record.decision;
    const floor = Number(result.supervision.memory.floor);
    const isLowered = reason === 'lowered';
    const [measure] = readings;
    const { spent: asked, miscounted } = budgetAfter({
      spent: world.asked,
      event,
      result,
      // Whatever its reason, an action is a correction asked for.
      spends: result.action ? [reason] : [],
      restores: ['at_floor', 'lowered', 'raised', 'resolved'],
    });
    const score = Number(Object(measure?.value).score);
    const misjudged =
      event === tick && isIdle(result)
        ? 'waits for what was measured'
        : misjudgedIn(result, score);
    const fault = faultOf({ world, floor, asked, isLowered });
    return {
      ...world,
      floor,
      asked,
      wrong: fault ?? misjudged ?? miscounted,
    };
  },
  whenOverdue: grounded,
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
      floor: FIRST,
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
