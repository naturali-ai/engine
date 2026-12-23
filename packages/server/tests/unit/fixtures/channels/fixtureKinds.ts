import { registerChannelKind } from 'src/lib/channelRegistry';

import type { ProviderCall } from './providerPayload';
import { slackChannel } from './slackChannel';
import { telegramChannel } from './telegramChannel';

export const SLACK_SIGNING_SECRET = 'slack-signing-secret';
export const TELEGRAM_WEBHOOK_KEY = 'telegram-webhook-key';

/** Registers the fixture kinds in front of a provider, and returns what removes them. */
export const registerFixtureKinds = (call: ProviderCall): (() => void) => {
  const disconnect = [
    registerChannelKind(
      slackChannel({ call, signingSecret: SLACK_SIGNING_SECRET })
    ),
    registerChannelKind(
      telegramChannel({
        call,
        webhookKey: TELEGRAM_WEBHOOK_KEY,
        webhookUrl: 'https://example.com/hooks',
      })
    ),
  ];
  return () => {
    for (const remove of disconnect) remove();
  };
};

const ANSWERS: Record<string, (token: string) => Record<string, unknown>> = {
  'auth.test': (token) => {
    return { ok: true, team_id: token.split('*')[0], user_id: 'UBOT' };
  },
  getMe: (token) => {
    const id = token.split(':')[0];
    return {
      ok: true,
      result: {
        id: Number(id),
        username: `bot${id}`,
        can_join_groups: !token.includes('nogroups'),
      },
    };
  },
};

/** What the provider answers a method, as documented. */
export const providerAnswer = (args: {
  method: string;
  token: string;
}): Record<string, unknown> => {
  return ANSWERS[args.method]?.(args.token) ?? { ok: true, result: true };
};
