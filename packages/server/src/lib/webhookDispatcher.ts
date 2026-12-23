import { signTimestampedWebhookPayload } from '@ttoss/auth-core';
import { readCappedBody } from '@ttoss/egress';
import createDebug from 'debug';
import { db } from 'src/db';

import { DomainError } from '../errors';
import { fetchWithEgressGuard } from './egressFetch';
import type { NaturaliEngineEvent } from './eventBus';
import { buildEventEnvelope, envelopeEventId } from './eventEnvelope';
import { subscriberReceivesEvent } from './eventMatching';
import { handleEvents } from './eventOutbox';
import { naturaliEngineHeader } from './headerPrefix';
import { signatureHeader } from './hmacSignature';
import {
  completeItem,
  drainQueue,
  heldItemCount,
  type QueueItem,
  registerQueue,
  retryItem,
} from './queue';
import { INTERNAL_FAILURE, toStoredError } from './storedError';
import { retryTransient } from './transientRetry';
import { isUniqueViolationOf } from './uniqueViolation';
import {
  createQueuedDelivery,
  findQueuedDelivery,
  kickDeliveries,
  webhookDeliveryQueue,
  type WebhookDeliveryRow,
} from './webhookDeliveryQueue';
import { decryptWebhookSecret } from './webhooks';

const log = createDebug('naturali-engine:webhooks');

const MAX_ATTEMPTS = 3;
const DELIVERY_TIMEOUT_MS = 10_000;

/**
 * How much of a subscriber's answer is kept on the delivery row. The field is
 * there so an operator can see why an endpoint rejected a call, which the first
 * kilobyte says; what it is not is a place to accumulate whatever a named host
 * returns, since the URL is tenant-written and the body is readable back
 * through `GET /webhook-deliveries/{delivery_id}`.
 */
const MAX_RESPONSE_BODY_CHARS = 1024;

/** First retry lands ~1s out, then ~2s, capped so a long outage stays polite. */
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 60_000;

/** Deliveries one drain claims at most. */
const BATCH = 20;

/** Deliveries a process sends at once, before it stops claiming more. */
const CONCURRENCY = 50;

/**
 * The signature header for one attempt.
 *
 * One scheme, `signTimestampedWebhookPayload` (`@ttoss/auth-core`): it signs
 * `<timestamp>.<body>` and ships the timestamp alongside the digest, so a
 * subscriber can reject a replayed body by age. A second header signing the
 * bare body would carry no such bound, and a subscriber verifying that one
 * would have no replay protection while believing the delivery is signed.
 */
const signatureHeaders = (args: { payload: string; secret: string }) => {
  return { [signatureHeader()]: signTimestampedWebhookPayload(args) };
};

/** Exponential backoff with jitter, so a fleet of retries does not sync up. */
const backoffMs = (args: { attempts: number }) => {
  const exponential = Math.min(
    BASE_BACKOFF_MS * 2 ** (args.attempts - 1),
    MAX_BACKOFF_MS
  );
  return exponential + Math.floor(Math.random() * exponential * 0.25);
};

/** What an attempt leaves on the row. */
type DeliveryOutcome = {
  status: 'queued' | 'completed' | 'failed';
  attempts?: number;
  statusCode?: number | null;
  responseBody: string | null;
  /** When a delivery still queued is due again; null once it is over. */
  nextAttemptAt: Date | null;
};

/**
 * Writes an attempt's outcome on the row and settles its item by it, both or
 * neither: a delivery waiting for a retry is due when `next_attempt_at` says.
 * A worker whose item another one took over writes nothing.
 */
const recordOutcome = async (args: {
  item: QueueItem;
  delivery: WebhookDeliveryRow;
  outcome: DeliveryOutcome;
}): Promise<void> => {
  const { delivery, item, outcome } = args;
  await db.sequelize.transaction(async (transaction) => {
    const { nextAttemptAt } = outcome;
    const held = nextAttemptAt
      ? await retryItem({ item, availableAt: nextAttemptAt, transaction })
      : await completeItem({ item, transaction });
    if (!held) return;
    await db.WebhookDelivery.update(
      { ...outcome, lastAttemptAt: new Date() },
      { where: { id: delivery.id as number, status: 'queued' }, transaction }
    );
  });
  log(
    'recordOutcome: delivery=%s status=%s attempts=%d',
    delivery.publicId,
    outcome.status,
    outcome.attempts ?? delivery.attempts
  );
};

/** A failed attempt: the next one behind a backoff, or the end at the cap. */
const failedAttempt = (args: {
  attempt: number;
  statusCode: number | null;
  responseBody: string | null;
}): DeliveryOutcome => {
  const { attempt, responseBody, statusCode } = args;
  const exhausted = attempt >= MAX_ATTEMPTS;
  return {
    status: exhausted ? 'failed' : 'queued',
    attempts: attempt,
    statusCode,
    responseBody,
    nextAttemptAt: exhausted
      ? null
      : new Date(Date.now() + backoffMs({ attempts: attempt })),
  };
};

/**
 * A refusal as `response_body` records it: a `DomainError` as a recorded
 * failure, `{ error: { code, message, meta? } }`, so its code names the remedy.
 */
const closingReason = (error: unknown): string => {
  if (error instanceof DomainError) {
    return JSON.stringify({
      error: toStoredError({
        error,
        opaque: INTERNAL_FAILURE,
        label: 'webhook delivery',
      }),
    });
  }
  return error instanceof Error ? error.message : String(error);
};

/**
 * Ends a delivery without consuming an attempt: the cause is not something a
 * retry can fix, so the row is closed with the reason an operator needs rather
 * than left to burn its remaining attempts on the same failure. `attempts: 0`
 * and a null `statusCode` keep it distinguishable from an endpoint that
 * rejected the call.
 */
const abandoned = (error: unknown): DeliveryOutcome => {
  return {
    status: 'failed',
    responseBody: closingReason(error),
    nextAttemptAt: null,
  };
};

/**
 * The signed request of one attempt. A secret that cannot be decrypted (a
 * changed `SECRETS_ENCRYPTION_KEY`) throws here, before the request: an
 * unsigned delivery is worse than none.
 */
const signedRequest = (args: {
  delivery: WebhookDeliveryRow;
  webhook: InstanceType<(typeof db)['Webhook']>;
}) => {
  const { delivery, webhook } = args;
  const body = JSON.stringify(delivery.payload);
  const eventId = envelopeEventId({ payload: delivery.payload });
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...signatureHeaders({
        payload: body,
        secret: decryptWebhookSecret(webhook.secret),
      }),
      [naturaliEngineHeader('Event')]: delivery.eventType,
      [naturaliEngineHeader('Delivery')]: delivery.publicId,
      ...(eventId ? { [naturaliEngineHeader('Event-Id')]: eventId } : {}),
    },
    body,
  };
};

/** The stored prefix of an answer's body; null for one that cannot be read. */
const readAnswer = async (response: Response): Promise<string | null> => {
  try {
    // A UTF-8 character is at most 4 bytes, so this many bytes always decode
    // to at least `MAX_RESPONSE_BODY_CHARS` characters when the body has them.
    const body = await readCappedBody({
      response,
      maxBytes: 4 * MAX_RESPONSE_BODY_CHARS,
      onOverflow: 'cut',
      onReadError: 'rethrow',
    });
    return new TextDecoder().decode(body).slice(0, MAX_RESPONSE_BODY_CHARS);
  } catch {
    return null;
  }
};

/**
 * Performs exactly one HTTP attempt and answers what it leaves on the row. It
 * never loops: the next attempt, if there is one, is another claim of the item,
 * by whichever process makes it.
 */
const attemptDelivery = async (args: {
  delivery: WebhookDeliveryRow;
  webhook: InstanceType<(typeof db)['Webhook']>;
}): Promise<DeliveryOutcome> => {
  const { delivery, webhook } = args;

  let request: ReturnType<typeof signedRequest>;
  try {
    request = signedRequest(args);
  } catch (error) {
    return abandoned(error);
  }

  const attempt = delivery.attempts + 1;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => {
    controller.abort();
  }, DELIVERY_TIMEOUT_MS);

  try {
    // Guarded, like every other request the server makes to a URL a tenant
    // wrote: the address is checked after resolution and on every redirect hop,
    // so a public hostname cannot bounce the delivery into the deployment's own
    // network (`egressFetch.ts`).
    const response = await fetchWithEgressGuard(webhook.url, {
      ...request,
      signal: controller.signal,
    });
    const responseBody = await readAnswer(response);
    const statusCode = response.status;
    if (!response.ok) {
      return failedAttempt({ attempt, statusCode, responseBody });
    }
    return {
      status: 'completed',
      attempts: attempt,
      statusCode,
      responseBody,
      nextAttemptAt: null,
    };
  } catch (error) {
    // A refused destination is not a transient failure: no retry moves the URL,
    // and each attempt would be one more probe of the host it names. So the
    // delivery is closed with the reason, the way an unsignable one is.
    if (error instanceof DomainError && error.code === 'TOOL_EGRESS_BLOCKED') {
      return abandoned(error);
    }
    return failedAttempt({
      attempt,
      statusCode: null,
      responseBody: error instanceof Error ? error.message : String(error),
    });
  } finally {
    clearTimeout(timeoutId);
  }
};

/**
 * Sends the delivery an item names. A throw is the engine's own failure, never
 * the endpoint's, so it leaves the row as it is and the item is run again.
 */
const sendDelivery = async (args: { item: QueueItem }): Promise<void> => {
  const { item } = args;
  const found = await retryTransient({
    label: 'sendDelivery.find',
    operation: async () => {
      const delivery = await findQueuedDelivery(item);
      const webhook =
        delivery && (await db.Webhook.findByPk(delivery.webhookId));
      return webhook && { delivery, webhook };
    },
  });
  // Settled already, or deleted with its webhook.
  if (!found) return;
  const outcome = await attemptDelivery(found);
  await retryTransient({
    label: 'sendDelivery.recordOutcome',
    operation: () => {
      return recordOutcome({ item, delivery: found.delivery, outcome });
    },
  });
};

/** Writes the delivery of one webhook/event pair, unless it is written. */
const writeDelivery = async (args: {
  webhook: InstanceType<(typeof db)['Webhook']>;
  event: NaturaliEngineEvent;
}): Promise<void> => {
  const { event, webhook } = args;
  try {
    await createQueuedDelivery({
      webhookId: webhook.id as number,
      eventId: event.id,
      eventType: event.type,
      payload: buildEventEnvelope({ event }),
    });
  } catch (error) {
    const written = isUniqueViolationOf({
      error,
      index: 'webhook_deliveries_webhook_id_event_id_unique',
    });
    if (!written) throw error;
    log(
      'writeDelivery: already written webhook=%s event=%s',
      webhook.publicId,
      event.id
    );
  }
};

/** Writes one delivery per webhook the event matches. */
const handleEvent = async (event: NaturaliEngineEvent): Promise<void> => {
  const webhooks = await retryTransient({
    label: 'handleEvent.findWebhooks',
    operation: () => {
      return db.Webhook.findAll({
        where: { projectId: event.projectId, active: true },
      });
    },
  });

  for (const webhook of webhooks) {
    const matched = await subscriberReceivesEvent({
      carrier: 'webhooks',
      filter: {
        events: webhook.events,
        eventResources: webhook.eventResources,
        eventData: webhook.eventData,
      },
      policyIds: webhook.policyIds,
      event,
    });
    if (!matched) continue;

    await retryTransient({
      label: 'handleEvent.writeDelivery',
      operation: () => {
        return writeDelivery({ webhook, event });
      },
    });
    kickDeliveries();
  }
};

registerQueue({
  queue: webhookDeliveryQueue,
  handle: sendDelivery,
  retryDelayMs: ({ failures }) => {
    return backoffMs({ attempts: failures });
  },
  worker: {
    // Bounded here rather than by `concurrency`, under which a claim reserves
    // every free slot until it ends and a drain beside it claims nothing.
    batch: () => {
      const free = CONCURRENCY - heldItemCount({ queue: webhookDeliveryQueue });
      return Math.max(0, Math.min(BATCH, free));
    },
    intervalMs: 5_000,
    intervalEnv: 'WEBHOOK_SCHEDULER_INTERVAL_MS',
    disabledEnv: 'WEBHOOK_SCHEDULER_DISABLED',
  },
});

/** One tick of the deliveries' queue, which the tests drive by hand. */
export const sweepDueWebhookDeliveries = (
  args: { now?: Date } = {}
): Promise<number> => {
  return drainQueue({ queue: webhookDeliveryQueue, now: args.now });
};

handleEvents({ subscriber: 'webhooks', handle: handleEvent });
