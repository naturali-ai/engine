/** The PostgreSQL error code a query error carries, if any. */
export const errorCodeOf = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null) return undefined;
  for (const key of ['original', 'parent'] as const) {
    const nested: unknown = (error as Record<string, unknown>)[key];
    if (typeof nested === 'object' && nested !== null) {
      const code = (nested as Record<string, unknown>).code;
      if (typeof code === 'string') return code;
    }
  }
  return undefined;
};

/** When to come back for a lock that another short transaction holds. */
export const LOCK_RETRY_MS = 50;

/** Postgres' `lock_not_available`: `NOWAIT`, or a `lock_timeout` that ended. */
export const isLockNotAvailable = (error: unknown): boolean => {
  return errorCodeOf(error) === '55P03';
};
