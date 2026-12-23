// Registers the queues what it stores is handled on.
import 'src/lib/queues';

import { Router } from '@ttoss/http-server';
import type { Context } from 'src/Context';
import type { WebhookRequest } from 'src/lib/channelDefinition';
import { receiveWebhook } from 'src/lib/channelWebhook';

/** The first value of each name: no provider signs over a repeated one. */
const firstValues = (
  bag: Readonly<Record<string, string | string[] | undefined>>
): Record<string, string | undefined> => {
  return Object.fromEntries(
    Object.entries(bag).map(([name, value]) => {
      return [name, Array.isArray(value) ? value[0] : value];
    })
  );
};

const requestOf = (ctx: Context): WebhookRequest => {
  return {
    method: ctx.method,
    headers: firstValues(ctx.headers),
    query: firstValues(ctx.query),
    body: ctx.hookRawBytes ?? Buffer.alloc(0),
  };
};

const receive = async (ctx: Context): Promise<void> => {
  const { kind, channel_id: channelId } = ctx.params;
  const { status, body, contentType } = await receiveWebhook({
    kind,
    channelId: channelId ?? null,
    request: requestOf(ctx),
  });
  ctx.status = status;
  ctx.body = body;
  if (contentType) ctx.type = contentType;
};

/**
 * Where providers send a channel's messages: one URL per kind for an app the
 * deployment owns, or one per channel. Outside `/api/v1`: the kind verifies the
 * provider's own signature, and answers its URL check (`GET`).
 */
const channelHooksRouter = new Router<Context>();

channelHooksRouter.get('/hooks/channels/:kind', receive);
channelHooksRouter.post('/hooks/channels/:kind', receive);
channelHooksRouter.get('/hooks/channels/:kind/:channel_id', receive);
channelHooksRouter.post('/hooks/channels/:kind/:channel_id', receive);

export { channelHooksRouter };
