import { listAt, numberAt, recordAt, textAt } from './discordPayload';
import { askDiscord, callDiscord, discordRefusal } from './discordRest';

/**
 * What this process has learned of Discord's ids, so that a busy server is not
 * asked for one again per message. All of it can be asked for again.
 */

const MAX_ENTRIES = 10_000;

const remembering = <T>(args: { ttlMs: number }) => {
  const entries = new Map<string, { value: T; at: number }>();
  const asking = new Map<string, Promise<T>>();
  const get = (key: string): T | undefined => {
    const entry = entries.get(key);
    if (!entry || Date.now() - entry.at > args.ttlMs) return undefined;
    return entry.value;
  };
  return {
    set: (key: string, value: T): void => {
      if (entries.size >= MAX_ENTRIES) entries.clear();
      entries.set(key, { value, at: Date.now() });
    },
    /**
     * What is known of `key`, else `ask`'s answer, asked once however many
     * wait for it. `ask` remembers what it may; a failure is not remembered.
     */
    recall: (recallArgs: {
      key: string;
      ask: () => Promise<T>;
    }): Promise<T> => {
      const { ask, key } = recallArgs;
      const known = get(key);
      if (known !== undefined) return Promise.resolve(known);
      const inFlight = asking.get(key);
      if (inFlight) return inFlight;
      const answer = ask().finally(() => {
        asking.delete(key);
      });
      asking.set(key, answer);
      return answer;
    },
  };
};

const HOUR_MS = 60 * 60 * 1000;

/** The text channel of each thread; `null` for a channel that is no thread. */
const parents = remembering<string | null>({ ttlMs: 24 * HOUR_MS });
/** A bot added to a server again gets another role. */
const botRoles = remembering<string | null>({ ttlMs: HOUR_MS });
const directChannels = remembering<string>({ ttlMs: 24 * HOUR_MS });

/** Discord's thread types: announcement, public and private. */
const THREAD_TYPES: readonly (number | null)[] = [10, 11, 12];

/** Notes what a channel object says of its place; the parent it has as a thread. */
export const rememberChannel = (channel: unknown): string | null => {
  const id = textAt({ value: channel, key: 'id' });
  const parent = THREAD_TYPES.includes(
    numberAt({ value: channel, key: 'type' })
  )
    ? textAt({ value: channel, key: 'parent_id' })
    : null;
  if (id) parents.set(id, parent);
  return parent;
};

/** Notes every channel and open thread of a server the gateway describes. */
export const rememberServer = (guild: unknown): void => {
  for (const key of ['channels', 'threads']) {
    for (const channel of listAt({ value: guild, key })) {
      rememberChannel(channel);
    }
  }
};

/** The text channel a thread is in; `null` when `channelId` is no thread. */
export const threadParentOf = (args: {
  token: string;
  channelId: string;
}): Promise<string | null> => {
  const { channelId, token } = args;
  return parents.recall({
    key: channelId,
    ask: async () => {
      const answer = await askDiscord({
        token,
        method: 'GET',
        path: `/channels/${channelId}`,
      });
      if (answer.ok) return rememberChannel(answer.body);
      // Deleted since, or out of the bot's sight: nothing is answered inside it.
      if (answer.status === 403 || answer.status === 404) return null;
      throw discordRefusal(answer);
    },
  });
};

/**
 * The role Discord made for the bot in a server, or `null`. It has the bot's
 * name, so the mention autocomplete offers both and people pick the role.
 */
export const botRoleIn = (args: {
  token: string;
  guildId: string;
  botUserId: string;
}): Promise<string | null> => {
  const { botUserId, guildId, token } = args;
  const key = `${guildId}:${botUserId}`;
  return botRoles.recall({
    key,
    ask: async () => {
      const answer = await askDiscord({
        token,
        method: 'GET',
        path: `/guilds/${guildId}/roles`,
      });
      if (answer.status === 403 || answer.status === 404) return null;
      if (!answer.ok) throw discordRefusal(answer);
      const role = listAt({ value: { roles: answer.body }, key: 'roles' }).find(
        (candidate) => {
          const tags = recordAt({ value: candidate, key: 'tags' });
          return tags.bot_id === botUserId;
        }
      );
      const roleId = textAt({ value: role, key: 'id' });
      botRoles.set(key, roleId);
      return roleId;
    },
  });
};

type DirectMessages = { channelId: string; userId: string };

/** Notes the direct message channel a person wrote in, per connected channel. */
export const rememberDirectChannel = (
  args: DirectMessages & { directChannelId: string }
): void => {
  directChannels.set(`${args.channelId}:${args.userId}`, args.directChannelId);
};

/** Discord's channel for a person's direct messages, opened where there is none. */
export const directChannelOf = (
  args: DirectMessages & { token: string }
): Promise<string> => {
  return directChannels.recall({
    key: `${args.channelId}:${args.userId}`,
    ask: async () => {
      const opened = await callDiscord({
        token: args.token,
        method: 'POST',
        path: '/users/@me/channels',
        body: { recipient_id: args.userId },
      });
      const directChannelId = textAt({ value: opened, key: 'id' });
      if (!directChannelId) throw new Error('Discord opened no direct message');
      rememberDirectChannel({ ...args, directChannelId });
      return directChannelId;
    },
  });
};
