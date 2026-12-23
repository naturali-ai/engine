import { verifyTimestampedWebhookSignature } from '@ttoss/auth-core';
import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import { DomainError, notFound } from 'src/errors';
import { signatureHeader } from 'src/lib/hmacSignature';
import { findWebhookTriggerForDelivery } from 'src/lib/triggers';
import { isUniqueViolationOf } from 'src/lib/uniqueViolation';

const hooksRouter = new Router<Context>();

/**
 * `t=<unix>,v1=<hex>` over `<t>.<body>`, the only scheme accepted. Its digest
 * names one signed delivery, so it keys the firing.
 */
const verifySignature = (args: {
  secret: string;
  rawBody: string;
  header?: string;
  triggerPublicId: string;
}): { idempotencyKey: string } | null => {
  if (!args.header) return null;
  const verified = verifyTimestampedWebhookSignature({
    secret: args.secret,
    payload: args.rawBody,
    signature: args.header,
  });
  return verified
    ? { idempotencyKey: `${verified.digest}:${args.triggerPublicId}` }
    : null;
};

/**
 * Turns the raw request body into fire-time input. A JSON object is used as-is;
 * any other JSON value is wrapped as `{ payload: <value> }`. Invalid JSON is a
 * `400`.
 */
const parseHookInput = (rawBody: string): Record<string, unknown> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new DomainError(
      'HOOK_INVALID_JSON',
      'Inbound hook body is not valid JSON.'
    );
  }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return { payload: parsed };
};

/**
 * Public, HMAC-authenticated inbound endpoint for webhook triggers. Deliberately
 * outside `/api/v1`: no bearer auth, no snake→camel case transform of the
 * external payload, and excluded from the generated SDK/CLI/MCP surface.
 */
hooksRouter.post('/hooks/triggers/:trigger_id', async (ctx: Context) => {
  const triggerId = ctx.params.trigger_id;

  const trigger = await findWebhookTriggerForDelivery({ id: triggerId });
  // Unknown or non-webhook trigger → 404 (existence is not leaked).
  if (!trigger) {
    throw notFound({ noun: 'Trigger', id: triggerId });
  }

  const rawBody = (ctx.hookRawBody as string | undefined) ?? '';
  const signature = verifySignature({
    secret: trigger.secret,
    rawBody,
    header: ctx.get(signatureHeader()) || undefined,
    triggerPublicId: triggerId,
  });
  if (!signature) {
    throw new DomainError('UNAUTHORIZED', 'Invalid or missing signature.');
  }

  // Inactive is only revealed after a valid signature.
  if (!trigger.active) {
    throw new DomainError('TRIGGER_NOT_ACTIVE', 'Trigger is inactive.');
  }

  const fireInput = parseHookInput(rawBody);

  // Lazy so mounting this router does not front-load triggerDispatch's graph at
  // server init — that reordered module init and broke the orchestrations↔engine
  // cycle, 500ing every orchestration-run POST.
  const { acceptFiring } = await import('../lib/triggerDispatch');

  // Pre-flight synchronously (invalid input → 400, etc.), then acknowledge the
  // stored firing, which the queue runs.
  const firing = await acceptFiring({
    triggerPublicId: triggerId,
    source: 'webhook',
    fireInput,
    idempotencyKey: signature.idempotencyKey,
  }).catch((error: unknown) => {
    if (
      isUniqueViolationOf({
        error,
        index: 'trigger_firings_idempotency_key_unique',
      })
    ) {
      throw new DomainError(
        'HOOK_DELIVERY_REPLAYED',
        'This signed delivery was already accepted.'
      );
    }
    throw error;
  });

  ctx.status = 202;
  ctx.body = {
    firing_id: firing.publicId,
    trigger_id: triggerId,
    status: firing.status,
  };
});

export { hooksRouter };
