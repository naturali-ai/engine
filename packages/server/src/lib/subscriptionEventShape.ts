import { DomainError } from '../errors';
import { assertEnumField } from './enumField';
import {
  SUBSCRIPTION_STATUSES,
  type SubscriptionStatus,
} from './subscriptionState';

const MAX_NAME_LENGTH = 255;

/** How far ahead of this server's clock a gateway's may run. */
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;

const INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

export const refuseField = (args: {
  field: string;
  message: string;
}): DomainError => {
  return new DomainError('VALIDATION_FAILED', `${args.field} ${args.message}`, {
    field: args.field,
  });
};

const readName = (args: { value: unknown; field: string }): string => {
  const { value, field } = args;
  if (typeof value !== 'string' || !value || value.length > MAX_NAME_LENGTH) {
    throw refuseField({
      field,
      message: `must be a string of 1 to ${MAX_NAME_LENGTH} characters.`,
    });
  }
  return value;
};

const readInstant = (args: { value: unknown; field: string }): Date => {
  const { value, field } = args;
  const instant =
    typeof value === 'string' && INSTANT.test(value) ? new Date(value) : null;
  if (!instant || Number.isNaN(instant.getTime())) {
    throw refuseField({
      field,
      message: 'must be an ISO 8601 date and time with its offset.',
    });
  }
  return instant;
};

const readOptionalInstant = (args: {
  value: unknown;
  field: string;
}): Date | null => {
  return args.value === undefined || args.value === null
    ? null
    : readInstant(args);
};

/**
 * An event dated ahead of the clock would make every real one after it older,
 * and so ignored.
 */
const readOccurredAt = (args: { value: unknown; now: Date }): Date => {
  const field = 'occurred_at';
  const occurredAt = readInstant({ value: args.value, field });
  if (occurredAt.getTime() > args.now.getTime() + MAX_CLOCK_SKEW_MS) {
    throw refuseField({ field, message: 'must not be in the future.' });
  }
  return occurredAt;
};

export type SubscriptionEventBody = {
  external_reference?: unknown;
  id?: unknown;
  occurred_at?: unknown;
  actor_id?: unknown;
  actor_group_id?: unknown;
  plan_id?: unknown;
  status?: unknown;
  current_period_start?: unknown;
  current_period_end?: unknown;
  ends_at?: unknown;
};

export type SubscriptionEventInput = {
  externalReference: string;
  eventId: string;
  occurredAt: Date;
  subscriber: { type: 'actor' | 'actor_group'; publicId: string };
  planId: string;
  status: SubscriptionStatus;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  endsAt: Date | null;
};

const readSubscriber = (
  body: SubscriptionEventBody
): SubscriptionEventInput['subscriber'] => {
  const { actor_id: actorId, actor_group_id: groupId } = body;
  const named = (id: unknown) => {
    return id !== undefined && id !== null;
  };
  if (named(actorId) === named(groupId)) {
    throw refuseField({
      field: 'actor_id',
      message: 'or actor_group_id names the subscriber: exactly one of them.',
    });
  }
  return named(actorId)
    ? {
        type: 'actor',
        publicId: readName({ value: actorId, field: 'actor_id' }),
      }
    : {
        type: 'actor_group',
        publicId: readName({ value: groupId, field: 'actor_group_id' }),
      };
};

/** An event states the subscription whole, so what it leaves out is cleared. */
export const readSubscriptionEvent = (args: {
  body: SubscriptionEventBody;
  now: Date;
}): SubscriptionEventInput => {
  const { body, now } = args;
  const status = assertEnumField({
    field: 'status',
    value: body.status ?? null,
    allowed: SUBSCRIPTION_STATUSES,
  });
  if (!status) throw refuseField({ field: 'status', message: 'is required.' });
  const currentPeriodStart = readOptionalInstant({
    value: body.current_period_start,
    field: 'current_period_start',
  });
  const currentPeriodEnd = readOptionalInstant({
    value: body.current_period_end,
    field: 'current_period_end',
  });
  const endsAt = readOptionalInstant({ value: body.ends_at, field: 'ends_at' });
  if (
    currentPeriodStart &&
    currentPeriodEnd &&
    currentPeriodEnd <= currentPeriodStart
  ) {
    throw refuseField({
      field: 'current_period_end',
      message: 'must be after current_period_start.',
    });
  }
  return {
    externalReference: readName({
      value: body.external_reference,
      field: 'external_reference',
    }),
    eventId: readName({ value: body.id, field: 'id' }),
    occurredAt: readOccurredAt({ value: body.occurred_at, now }),
    subscriber: readSubscriber(body),
    planId: readName({ value: body.plan_id, field: 'plan_id' }),
    status,
    currentPeriodStart,
    currentPeriodEnd,
    // Nothing is scheduled once it ended, though gateways keep stating the date.
    endsAt: status === 'ended' ? null : endsAt,
  };
};
