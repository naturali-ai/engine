import type { JsonObject, JsonValue, StepResult } from 'src/index';
import type { SupervisionEvent } from 'src/supervision/types';

import { sent } from '../fixtures/supervision';
import type { Move, World } from './model';
import { type Edit, shelf } from './samples';
import { anyMoves } from './stock';

type Band = { act_at: number; back_at: number; aim_at: number };

type Kept = {
  /** The limits, moved apart from the supervision. */
  band: Band;
  /** Whether the last level recorded stands. */
  isTold: boolean;
  /** The corrections asked for since the level last held. */
  asked: number;
  wrong: string | null;
};

const RELAPSES = 1;

/** What a person may not ask for: it says neither a floor nor a ceiling. */
const EQUAL = { act_at: 1, back_at: 1, aim_at: 1 };

const isCeiling = ({ act_at, back_at }: Band): boolean => {
  return back_at < act_at;
};

/** Whether the first level is as good as the second, or better. */
const isAsGood = (band: Band, level: number, than: number): boolean => {
  return isCeiling(band) ? level <= than : level >= than;
};

/** The limits after a decision, as the rule says and not as the kind does. */
const bandAfter = (args: {
  band: Band;
  reason: string;
  input: JsonValue;
  level: number;
}): Band => {
  const { band, reason, input, level } = args;
  if (reason === 'adjusted') {
    const { act_at, back_at, aim_at } = input as Band;
    return { act_at, back_at, aim_at };
  }
  if (reason !== 'gained') return band;
  const { act_at, back_at, aim_at } = band;
  return {
    act_at: level + (act_at - aim_at),
    back_at: level + (back_at - aim_at),
    aim_at: level,
  };
};

const firstOf = (faults: [boolean, string][]): string | null => {
  const found = faults.find(([isSo]) => {
    return isSo;
  });
  return found?.[1] ?? null;
};

const askedAfter = (asked: number, reason: string): number => {
  if (reason === 'relapsed') return asked + 1;
  return reason === 'limit_reached' ? 1 : asked;
};

type Judged = {
  band: Band;
  level: number;
  action: JsonObject | null;
  reason: string;
  /** Whether it is good news that the level is better than ever. */
  keepsGains: boolean;
};

/** What a decision says of the level that is not so, or `null`. */
const misjudgedIn = (judged: Judged): string | null => {
  const { band, level, action, reason, keepsGains } = judged;
  const isGain = keepsGains && !isAsGood(band, band.aim_at, level);
  const faults: [boolean, string][] = [
    [
      action !== null && !isAsGood(band, band.act_at, level),
      'acts, and no limit was reached',
    ],
    [action !== null && action.reach !== band.aim_at, 'asks for another level'],
    [
      reason === 'back' && !isAsGood(band, level, band.back_at),
      'says it is back, and it is not',
    ],
    [
      reason === 'held' && isAsGood(band, band.act_at, level),
      'says it held, and it did not',
    ],
    [reason === 'gained' && !isGain, 'keeps what is no gain'],
    [reason === 'level_ok' && isGain, 'a gain is lost'],
  ];
  return firstOf(faults);
};

const isOrdered = ({ act_at, back_at, aim_at }: Band): boolean => {
  return isCeiling({ act_at, back_at, aim_at })
    ? aim_at <= back_at
    : act_at < back_at && back_at <= aim_at;
};

const isSame = (memory: StepResult['supervision']['memory'], band: Band) => {
  return Object.entries(band).every(([name, limit]) => {
    return memory[name] === limit;
  });
};

const follow = (args: {
  world: Kept;
  event: SupervisionEvent;
  result: StepResult;
  level: number;
}): Kept => {
  const { world, event, result, level } = args;
  const { action, record, supervision } = result;
  const { reason } = record.decision;
  const band = bandAfter({
    band: world.band,
    reason,
    input: event.input,
    level,
  });
  const asked = askedAfter(world.asked, reason);
  const isResting = record.decision.state_from === 'normal';
  const wrong =
    firstOf([
      [!isSame(supervision.memory, band), 'the limits are not in their place'],
      [!isOrdered(band), 'the limits are out of order'],
      [asked > 1 + RELAPSES, 'corrects for ever what does not hold'],
    ]) ??
    misjudgedIn({
      band: world.band,
      level,
      action,
      reason,
      keepsGains: isResting && supervision.config.keeps_gains === true,
    });
  return { ...world, band, asked, wrong };
};

/** Any level at any time, taken back only while it stands. */
const measures = (world: Kept, levels: number[]): Move<Kept>[] => {
  return anyMoves(levels).flatMap((move): Move<Kept>[] => {
    if (move.observes) return [{ ...move, world: { ...world, isTold: true } }];
    if (!move.withdraws) return [move];
    return world.isTold
      ? [{ ...move, world: { ...world, isTold: false } }]
      : [];
  });
};

/** Any level at any time, and a person who moves the limits. */
const levelWorld = (args: { levels: number[]; band: Band }): World<Kept> => {
  const { levels, band } = args;
  return {
    initial: { band, isTold: false, asked: 0, wrong: null },
    moves: ({ world }) => {
      return [
        ...measures(world, levels),
        ...[band, EQUAL].map((limits) => {
          const input = { ...limits, note: '' };
          const label = `adjusts to ${limits.act_at}`;
          return { label, sends: sent('adjust', input, 'r') };
        }),
      ];
    },
    follow: ({ world, event, result, readings }) => {
      const [{ status }] = [...result.record.inputs, { status: 'missing' }];
      // What does not count is no level, and is as good as nothing.
      const level =
        status === 'ok' ? Number(Object(readings[0]?.value).level) : NaN;
      return follow({ world, event, result, level });
    },
    broken: ({ world }) => {
      return world.wrong;
    },
  };
};

const levelIn = (band: Band, keeps_gains = true) => {
  const world = levelWorld({ levels: [0, 1, 2, 3], band });
  return (edit?: Edit) => {
    const times = { correct_within: 2, silent_for: 2, fresh_for: 2 };
    const { config, ...rest } = shelf({ ...times, edit });
    const limits = { ...band, keeps_gains, max_relapses: RELAPSES };
    return { ...rest, config: { ...config, ...limits }, world };
  };
};

export const aCeiling = levelIn({ act_at: 3, back_at: 2, aim_at: 1 });

export const aCeilingThatStays = levelIn(
  { act_at: 3, back_at: 2, aim_at: 1 },
  false
);

export const aFloor = levelIn({ act_at: 0, back_at: 1, aim_at: 2 });
