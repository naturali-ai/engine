import { DomainError } from '../errors';
import { naturaliEngineHeader } from './headerPrefix';

/** `<NATURALI_ENGINE_HEADER_PREFIX>Actor-Id`. */
export const actorIdHeaderName = (): string => {
  return naturaliEngineHeader('Actor-Id');
};

/**
 * The actor the request's header names, if it sends one. The prefix is read
 * only then, so a misconfigured one fails the requests that name the header
 * rather than every request.
 */
export const requestActorId = (
  headers: Record<string, string | string[] | undefined>
): string | undefined => {
  const named = Object.keys(headers).some((name) => {
    return name.toLowerCase().endsWith('actor-id');
  });
  if (!named) return undefined;
  const value = headers[actorIdHeaderName().toLowerCase()];
  return typeof value === 'string' ? value.trim() : undefined;
};

/** Refused rather than dropped, so a request never runs for the whole project when its caller named one person. */
export const actorHeaderInvalid = (
  reason: 'credential' | 'actor'
): DomainError => {
  return new DomainError(
    'ACTOR_HEADER_INVALID',
    reason === 'credential'
      ? `${actorIdHeaderName()} is accepted only from an API key scoped to a project, or an IAM token that key issued.`
      : `${actorIdHeaderName()} names no actor of the credential's project.`,
    { reason }
  );
};
