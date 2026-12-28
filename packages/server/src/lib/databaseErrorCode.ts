export { errorCodeOf, isLockNotAvailable } from '@naturali/engine-postgresdb';

/** When to come back for a lock that another short transaction holds. */
export const LOCK_RETRY_MS = 50;
