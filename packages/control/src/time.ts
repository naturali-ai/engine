const CANONICAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** `YYYY-MM-DDTHH:MM:SS.sssZ`: at a fixed width, two times compare as text. */
export const isCanonicalTime = (value: unknown): value is string => {
  if (typeof value !== 'string' || !CANONICAL_TIME.test(value)) return false;
  const date = new Date(value);
  return !Number.isNaN(date.getTime()) && date.toISOString() === value;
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
