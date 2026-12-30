/**
 * What a header stating who a request runs as is named, after the deployment's
 * prefix. Matched by suffix, so a misconfigured prefix fails only the requests
 * that name one.
 */
const CALLER_HEADERS = [
  'authorization',
  'on-behalf-of',
  'actor-id',
  'caller-context',
];

/**
 * The headers stating who a request runs as. Authentication reads these alone,
 * and a surface that dispatches a caller's request in process hands these on:
 * one missing from the list works on neither, so none is dropped on the way.
 */
export const callerHeaders = (
  headers: Record<string, string | string[] | undefined> | undefined
): Record<string, string> => {
  return Object.fromEntries(
    Object.entries(headers ?? {}).filter((entry): entry is [string, string] => {
      const [name, value] = entry;
      return (
        typeof value === 'string' &&
        CALLER_HEADERS.some((suffix) => {
          return name.toLowerCase().endsWith(suffix);
        })
      );
    })
  );
};
