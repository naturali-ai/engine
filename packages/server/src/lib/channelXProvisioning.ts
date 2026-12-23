import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import type { ChannelDefinition, ConnectedChannel } from './channelDefinition';
import { channelHookPrefix } from './channelHookUrl';
import { botUserIdOf, type XConfig, xCredential } from './channelXAccount';
import {
  addPublicKey,
  createChatSubscription,
  createWebhook,
  deleteSubscription,
  deleteWebhook,
  getPublicKeys,
  listWebhooks,
  textIn,
  XApiError,
  type XBudget,
  xBudget,
} from './channelXApi';
import { bearerOf, unavailable } from './channelXCredentials';
import { loggableError } from './loggableError';
import { isPlainObject } from './plainObject';

/**
 * What a bot's channel holds at X: a webhook of its own, the subscription to
 * the bot's messages and the bot's chat key.
 */

const log = createDebug('naturali-engine:channels');

/**
 * Each bounds every call of its step together: the request that creates a
 * channel waits on both.
 */
const PROVISION_BUDGET_MS = 30_000;
const TEARDOWN_BUDGET_MS = 10_000;

/** Reclaiming is a favour to the app: it takes no more of the budget than this. */
const RECLAIM_BUDGET_MS = 5_000;

type Connection = ChannelDefinition['connection'];

/** A step X refused, in its own words; anything else is X being unreachable. */
const attempt = async <T>(args: {
  step: string;
  run: () => Promise<T>;
}): Promise<T> => {
  try {
    return await args.run();
  } catch (error) {
    if (error instanceof DomainError) throw error;
    if (!(error instanceof XApiError) || error.status >= 500) {
      throw unavailable(error);
    }
    throw new DomainError(
      'CHANNEL_PROVISIONING_FAILED',
      `X refused to ${args.step}: ${error.detail || error.status}`,
      { provider_status: error.status }
    );
  }
};

/**
 * Deletes the app's webhooks of channels this deployment holds no more, left
 * where a teardown failed: each takes one of the app's few.
 */
const reclaimWebhooks = async (args: {
  prefix: string;
  token: string;
}): Promise<void> => {
  const { prefix, token } = args;
  const budget = xBudget(RECLAIM_BUDGET_MS);
  try {
    for (const hook of await listWebhooks({ token, budget })) {
      if (!hook.url.startsWith(prefix)) continue;
      const publicId = hook.url.slice(prefix.length);
      if ((await db.Channel.count({ where: { publicId } })) > 0) continue;
      await deleteWebhook({ token, webhookId: hook.id, budget });
    }
  } catch (error) {
    log('x: reclaimWebhooks failed %o', loggableError(error));
  }
};

/**
 * Registers the generated key and answers its version. X takes a few a day, so
 * one that is on the account already is not sent again.
 */
const registerKey = async (args: {
  token: string;
  userId: string;
  publicKey: Record<string, unknown>;
  budget: XBudget;
}): Promise<string> => {
  const registered = await getPublicKeys(args);
  const known = registered.find(({ publicKey }) => {
    return publicKey === args.publicKey.public_key;
  });
  if (known) return known.version;
  try {
    return await addPublicKey(args);
  } catch (error) {
    if (!(error instanceof XApiError) || error.status !== 429) throw error;
    throw new DomainError(
      'CHANNEL_KEY_REGISTRATION_LIMITED',
      'X takes only a few chat key registrations of a bot each day.',
      error.resetAt === null
        ? undefined
        : { reset_at: new Date(error.resetAt).toISOString() }
    );
  }
};

/**
 * The webhook and the subscription first, the key last: a failure before it
 * spends none of the day's registrations. Each step is stored as it is done, so
 * a teardown undoes the ones that were.
 */
export const provisionX = async (
  args: Parameters<NonNullable<Connection['provision']>>[0] & { kind: string }
): Promise<void> => {
  const { channel, kind, saveConfig } = args;
  const budget = xBudget(PROVISION_BUDGET_MS);
  const prefix = channelHookPrefix({ kind });
  const token = xCredential({ channel, name: 'bot_token' });
  const userId = botUserIdOf(channel);
  let { config } = channel;
  const save = async (change: Partial<XConfig>): Promise<void> => {
    config = { ...config, ...change };
    await saveConfig(config);
  };

  const bearer = await bearerOf({ channel, budget });
  await reclaimWebhooks({ prefix, token: bearer });
  const webhookId = await attempt({
    step: 'register the webhook',
    run: () => {
      return createWebhook({
        token: bearer,
        url: `${prefix}${channel.id}`,
        budget,
      });
    },
  });
  await save({ webhook_id: webhookId });
  const subscriptionId = await attempt({
    step: 'subscribe to the bot’s messages',
    run: () => {
      return createChatSubscription({ token, webhookId, userId, budget });
    },
  });
  await save({ subscription_id: subscriptionId });

  const publicKey = config.pending_public_key;
  if (!isPlainObject(publicKey)) return;
  const version = await attempt({
    step: 'register the bot’s chat key',
    run: () => {
      return registerKey({ token, userId, publicKey, budget });
    },
  });
  await save({ chat_key_version: version, pending_public_key: null });
};

/** The channel's webhooks: the one stored, else any an unheard answer registered. */
const webhooksOf = async (args: {
  channel: ConnectedChannel;
  kind: string;
  token: string;
  budget: XBudget;
}): Promise<string[]> => {
  const stored = textIn(args.channel.config, 'webhook_id');
  if (stored) return [stored];
  const url = `${channelHookPrefix({ kind: args.kind })}${args.channel.id}`;
  const hooks = await listWebhooks(args);
  return hooks.flatMap((hook) => {
    return hook.url === url ? [hook.id] : [];
  });
};

/**
 * Takes the webhook and the subscription back, each whatever becomes of the
 * other. The chat key stays on the account: registrations are few.
 */
export const teardownX = async (
  args: Parameters<Connection['teardown']>[0] & { kind: string }
): Promise<void> => {
  const { channel, kind } = args;
  const budget = xBudget(TEARDOWN_BUDGET_MS);
  const token = await bearerOf({ channel, budget });
  const subscriptionId = textIn(channel.config, 'subscription_id');
  const failures: unknown[] = [];
  const keep = (error: unknown) => {
    failures.push(error);
  };
  if (subscriptionId) {
    await deleteSubscription({ token, subscriptionId, budget }).catch(keep);
  }
  try {
    for (const webhookId of await webhooksOf({
      channel,
      kind,
      token,
      budget,
    })) {
      await deleteWebhook({ token, webhookId, budget });
    }
  } catch (error) {
    keep(error);
  }
  if (failures.length > 0) throw failures[0];
};
