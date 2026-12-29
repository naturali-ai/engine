import { bind, LEVEL_CONFIG } from '../fixtures/kinds';
import measured from '../fixtures/measured.json';
import { at, level, levelKind, run, start } from '../fixtures/supervision';

type Series = (typeof measured)[number];

const HOUR = 3600;

const DAY = 24 * HOUR;

/** A tenth above where it began is too much, and half of that is back. */
const limitsOf = ({ changes: [[, first]] }: Series) => {
  return {
    act_at: Math.ceil(first * 1.1),
    back_at: Math.floor(first * 1.05),
    aim_at: first,
  };
};

/** What was decided of a series read each day and at each change. */
const decidedOver = (series: Series, keeps_gains: boolean): string[] => {
  const { changes, hours } = series;
  const config = {
    ...LEVEL_CONFIG,
    ...limitsOf(series),
    keeps_gains,
    fresh_for: 3 * DAY,
    silent_for: DAY,
    correct_within: 14 * DAY,
    hold_for: 3 * DAY,
    max_relapses: 2,
    roles: { ...LEVEL_CONFIG.roles, executor: bind('b', 'agent') },
  };
  let supervision = start({ kind: levelKind, config });
  const told: string[] = [];
  for (let hour = 1; hour <= hours + 1; hour += 1) {
    const last = changes.findLast(([from]) => {
      return from < hour;
    });
    const value = Number(last?.[1]);
    const now = at(hour * HOUR);
    const readings = [level(hour * HOUR - 1, value, hour)];
    const result = run({ kind: levelKind, supervision, now, readings });
    const { state_from, state_to, reason } = result.record.decision;
    if (state_from !== state_to || reason === 'gained') {
      told.push(`day ${Math.floor(hour / 24)}: ${reason} at ${value}`);
    }
    ({ supervision } = result);
  }
  return told;
};

/**
 * The history of two repositories, with nobody to correct them: each climb is
 * told at the first measure that is too much, and once.
 */
describe('a level that was measured', () => {
  test.each(measured)('$name', (series) => {
    expect(decidedOver(series, false)).toEqual(series.told);
  });

  test.each(measured)('$name, and its gains are kept', (series) => {
    expect(decidedOver(series, true)).toEqual(series.told_with_gains);
  });
});
