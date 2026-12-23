import { DomainError } from '../errors';

/** Refusals of a state that passes, beside a limit or a service that is down. */
const PASSING_CODES: ReadonlySet<string> = new Set([
  'GENERATION_ALREADY_IN_PROGRESS',
  'PROJECT_PAUSED',
  'CONVERSATION_POSITION_CONFLICT',
]);

const PASSING_STATUSES: ReadonlySet<number> = new Set([429, 502, 503]);

/**
 * Whether the work was refused for a reason that stands (the session closed,
 * its agent deleted): asked again it is refused again. A failure that is not a
 * refusal may pass.
 */
export const isStandingRefusal = (error: unknown): boolean => {
  return (
    error instanceof DomainError &&
    !PASSING_CODES.has(error.code) &&
    !PASSING_STATUSES.has(error.httpStatus)
  );
};
