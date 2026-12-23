import { createChat, type ServerChat } from '@xdevplatform/chat-xdk-server';

import { keyChangeEvent, postedMessageEvent } from './xChatEvents';

/** The people who write a bot: their X clients encrypt to it and read it. */

/** A chat key as `GET /2/users/{id}/public_keys` lists it. */
export type XKey = {
  public_key: string;
  signing_public_key: string;
  identity_public_key_signature: string;
  public_key_version: string;
};

export const xKeyOf = (args: {
  registration: ReturnType<ServerChat['generateKeypairs']>['publicKey'];
  version: string;
}): XKey => {
  return {
    public_key: args.registration.publicKey,
    signing_public_key: args.registration.signingPublicKey,
    identity_public_key_signature: args.registration.identityPublicKeySignature,
    public_key_version: args.version,
  };
};

/** A person who opened an encrypted conversation with a bot. */
export const meetBot = async (args: {
  botId: string;
  botKey: XKey;
  person: string;
}) => {
  const { botId, botKey, person } = args;
  const version = '5';
  const chat = await createChat();
  const registration = chat.generateKeypairs().publicKey;
  const key = xKeyOf({ registration, version });
  const members = [
    { userId: person, key },
    { userId: botId, key: botKey },
  ];
  chat.setIdentity({ userId: person, signingKeyVersion: version });
  chat.setSigningKeys(
    members.map((member) => {
      return {
        userId: member.userId,
        publicKeyVersion: member.key.public_key_version,
        publicKey: member.key.signing_public_key,
        identityPublicKey: member.key.public_key,
        identityPublicKeySignature: member.key.identity_public_key_signature,
      };
    })
  );
  const change = chat.prepareConversationKeyChange({
    publicKeys: members.map((member) => {
      return {
        userId: member.userId,
        identityPublicKey: member.key.public_key,
        publicKeyVersion: member.key.public_key_version,
      };
    }),
  });
  const { conversationId } = change;
  const keyChange = keyChangeEvent({
    action: change.actionSignatures[0],
    senderId: person,
    conversationId,
  });
  return {
    key,
    conversationId,
    keyChange,
    encrypt: (
      text: string,
      attachments?: Parameters<ServerChat['encryptMessage']>[0]['attachments']
    ): string => {
      return chat.encryptMessage({
        conversationId,
        text,
        attachments,
        conversationKey: change.conversationKey,
        conversationKeyVersion: change.conversationKeyVersion,
      }).eventB64;
    },
    /** The text of a message the bot posted; `null` for one that does not verify. */
    read: (body: Record<string, unknown>): string | null => {
      const posted = postedMessageEvent({
        body: {
          message_id: String(body.message_id),
          encoded_message_create_event: String(
            body.encoded_message_create_event
          ),
          encoded_message_event_signature: String(
            body.encoded_message_event_signature
          ),
        },
        senderId: botId,
        conversationId,
      });
      const { events } = chat.decryptEvents({ events: [keyChange, posted] });
      const message = events.find(({ event }) => {
        return event.type === 'message' && event.verified;
      });
      return message?.event.content?.text ?? null;
    },
  };
};
