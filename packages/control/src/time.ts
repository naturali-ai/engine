const CANONICAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** `YYYY-MM-DDTHH:MM:SS.sssZ`: at a fixed width, two times compare as text. */
export const isCanonicalTime = (value: unknown): value is string => {
  if (typeof value !== 'string' || !CANONICAL_TIME.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
};

/** Some thirty years. Past the year 9999 no time can be written. */
export const MAX_SECONDS = 10 ** 9;

export const DELAY = `whole seconds, at most ${MAX_SECONDS} either way`;

export const isDelay = (value: unknown): value is number => {
  return Number.isInteger(value) && Math.abs(Number(value)) <= MAX_SECONDS;
};

/** What a deadline is counted by: it is never due as it begins. */
export const isTimeout = (value: unknown): value is number => {
  return isDelay(value) && value >= 1;
};

/** The host writes every time, so another form is its defect and no data. */
export const requireTimes = (times: (string | null)[]): void => {
  for (const time of times) {
    if (time !== null && !isCanonicalTime(time)) {
      throw new RangeError('a time is written YYYY-MM-DDTHH:MM:SS.sssZ');
    }
  }
};

/** `undefined` when the result leaves the years a canonical time can write. */
export const addSeconds = (args: {
  time: string;
  seconds: number;
}): string | undefined => {
  const date = new Date(Date.parse(args.time) + args.seconds * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  const result = date.toISOString();
  return isCanonicalTime(result) ? result : undefined;
};
