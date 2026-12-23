import {
  base64ToBytes,
  bytesToBase64,
  createChat,
  type Event,
  type ServerChat,
} from '@xdevplatform/chat-xdk-server';

import type { ConnectedChannel } from './channelDefinition';
import { botUserIdOf, chatKeyVersionOf, xCredential } from './channelXAccount';
import {
  getConversationKeyEvents,
  getPublicKeys,
  type XBudget,
  type XPublicKey,
} from './channelXApi';

/** The end-to-end encryption of an x channel's conversations. */

/** Runs with a chat of its own, whose keys are wiped from memory after it. */
const withChat = async <T>(
  run: (chat: ServerChat) => T | Promise<T>
): Promise<T> => {
  const chat = await createChat();
  try {
    return await run(chat);
  } finally {
    chat.free();
  }
};

const importKeys = (args: {
  chat: ServerChat;
  privateKeys: string;
  version?: string;
}): void => {
  const keys = base64ToBytes(args.privateKeys);
  if (!keys) throw new Error('the chat keys are not base64');
  try {
    args.chat.importKeys({ keys, signingKeyVersion: args.version });
  } finally {
    keys.fill(0);
  }
};

/** A new key pair: the private half to store, the public one to register. */
export const generateChatKeys = (): Promise<{
  privateKeys: string;
  registration: Record<string, unknown>;
}> => {
  return withChat((chat) => {
    const { publicKey } = chat.generateKeypairs();
    const keys = chat.exportKeys();
    const privateKeys = bytesToBase64(keys);
    keys.fill(0);
    return {
      privateKeys,
      registration: {
        public_key: publicKey.publicKey,
        signing_public_key: publicKey.signingPublicKey,
        identity_public_key_signature: publicKey.identityPublicKeySignature,
        signing_public_key_signature: publicKey.signingPublicKeySignature,
        registration_method: publicKey.registrationMethod,
      },
    };
  });
};

/** X lists a key as SPKI, whose last 65 bytes are the point the SDK gives. */
const POINT_LENGTH = 65;

/** Whether exported private keys are the ones registered; `null` for no keys at all. */
export const matchesRegistered = (args: {
  privateKeys: string;
  registered: XPublicKey | undefined;
}): Promise<boolean | null> => {
  return withChat((chat) => {
    try {
      importKeys({ chat, privateKeys: args.privateKeys });
    } catch {
      return null;
    }
    const own = Buffer.from(chat.getPublicKeys().identity, 'base64');
    const listed = Buffer.from(args.registered?.publicKey ?? '', 'base64');
    return listed.subarray(-POINT_LENGTH).equals(own);
  });
};

/** A one-to-one conversation is named by its two users, the lower id first. */
export const conversationWith = (args: {
  channel: ConnectedChannel;
  person: string;
}): string => {
  return [botUserIdOf(args.channel), args.person]
    .sort((a, b) => {
      return a.length - b.length || (a < b ? -1 : 1);
    })
    .join(':');
};

type Conversation = {
  channel: ConnectedChannel;
  person: string;
  budget: XBudget;
};

/** Runs with the bot's chat, able to verify what either side signed. */
const withBotChat = async <T>(
  args: Conversation & { run: (chat: ServerChat) => Promise<T> }
): Promise<T> => {
  const { budget, channel, person } = args;
  const userId = botUserIdOf(channel);
  const version = chatKeyVersionOf(channel);
  const token = xCredential({ channel, name: 'bot_token' });
  const signingKeys = await Promise.all(
    [person, userId].map(async (member) => {
      const keys = await getPublicKeys({ token, userId: member, budget });
      return keys.map((key) => {
        return {
          userId: member,
          publicKeyVersion: key.version,
          publicKey: key.signingPublicKey,
          identityPublicKey: key.publicKey,
          identityPublicKeySignature: key.signature,
        };
      });
    })
  );
  return withChat((chat) => {
    importKeys({
      chat,
      privateKeys: xCredential({ channel, name: 'chat_private_keys' }),
      version,
    });
    chat.setIdentity({ userId, signingKeyVersion: version });
    chat.setCacheKeys(true);
    chat.setSigningKeys(signingKeys.flat());
    return args.run(chat);
  });
};

const keyEventsOf = (args: Conversation): Promise<string[]> => {
  return getConversationKeyEvents({
    token: xCredential({ channel: args.channel, name: 'bot_token' }),
    conversationId: conversationWith(args),
    budget: args.budget,
  });
};

/**
 * The message a delivery carries, or why it is not read: one that does not
 * verify is unsigned, or was sent unencrypted into an encrypted conversation.
 */
export const decryptMessage = (
  args: Conversation & { encodedEvent: string; keyChange: string | null }
): Promise<{ event: Event } | { refused: string }> => {
  const attempt = (chat: ServerChat, keyEvents: string[]) => {
    const result = chat.decryptEvents({
      events: [...keyEvents, args.encodedEvent],
    });
    const event = result.events.find((item) => {
      return item.event.type === 'message';
    })?.event;
    if (event?.verified) return { event };
    const refused = event
      ? 'its signature does not verify'
      : (result.errors[String(keyEvents.length)] ?? 'it holds no message');
    return { refused };
  };
  return withBotChat({
    ...args,
    run: async (chat) => {
      const first = attempt(chat, args.keyChange ? [args.keyChange] : []);
      if ('event' in first) return first;
      return attempt(chat, await keyEventsOf(args));
    },
  });
};

/** A message encrypted to the person, as X takes it, under an id of its own. */
export const encryptMessage = (
  args: Conversation & { text: string }
): Promise<{ message_id: string }> => {
  return withBotChat({
    ...args,
    run: async (chat) => {
      chat.decryptEvents({ events: await keyEventsOf(args) });
      const message = chat.encryptMessage({
        conversationId: conversationWith(args),
        text: args.text,
      });
      return {
        message_id: message.messageId,
        encoded_message_create_event: message.encodedMessageCreateEvent,
        encoded_message_event_signature: message.encodedMessageEventSignature,
        xdk_version: message.xdkVersion,
      };
    },
  });
};
