import type { ActionSignature } from '@xdevplatform/chat-xdk-server';

/**
 * X Chat events are Thrift binary structs. The SDK prepares the signed parts;
 * X wraps them into the event it delivers, which these rebuild.
 */

const STOP = Buffer.from([0]);

const field = (type: number, id: number) => {
  return Buffer.from([type, id >> 8, id & 0xff]);
};

const binary = (id: number, value: Buffer | string) => {
  const bytes = Buffer.from(value);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([field(11, id), length, bytes]);
};

/** An optional field, left out when absent. */
const optional = (id: number, value: string | undefined) => {
  return value === undefined ? Buffer.alloc(0) : binary(id, value);
};

const struct = (id: number, body: Buffer) => {
  return Buffer.concat([field(12, id), body]);
};

const event = (args: {
  messageId: string;
  senderId: string;
  conversationId: string;
  detail: Buffer;
  signature?: Buffer;
}): string => {
  return Buffer.concat([
    binary(2, args.messageId),
    binary(3, args.senderId),
    binary(4, args.conversationId),
    struct(7, args.detail),
    ...(args.signature ? [struct(9, args.signature)] : []),
    STOP,
  ]).toString('base64');
};

/** The event with the time X puts on it, in epoch milliseconds. */
export const writtenAt = (args: { event: string; sentAt: number }): string => {
  return Buffer.concat([
    binary(6, String(args.sentAt)),
    Buffer.from(args.event, 'base64'),
  ]).toString('base64');
};

/** The key-change event X delivers for a change `prepareConversationKeyChange` signed. */
export const keyChangeEvent = (args: {
  action: ActionSignature;
  senderId: string;
  conversationId: string;
}): string => {
  const { messageEventSignature: sig } = args.action;
  return event({
    messageId: args.action.messageId,
    senderId: args.senderId,
    conversationId: args.conversationId,
    detail: Buffer.from(args.action.encodedMessageEventDetail, 'base64'),
    signature: Buffer.concat([
      optional(1, sig.signature),
      optional(2, sig.publicKeyVersion),
      optional(3, sig.signatureVersion),
      STOP,
    ]),
  });
};

/** The message event X delivers for a `POST /2/chat/conversations/{id}/messages` body. */
export const postedMessageEvent = (args: {
  body: {
    message_id: string;
    encoded_message_create_event: string;
    encoded_message_event_signature: string;
  };
  senderId: string;
  conversationId: string;
}): string => {
  return event({
    messageId: args.body.message_id,
    senderId: args.senderId,
    conversationId: args.conversationId,
    detail: Buffer.concat([
      struct(1, Buffer.from(args.body.encoded_message_create_event, 'base64')),
      STOP,
    ]),
    signature: Buffer.from(args.body.encoded_message_event_signature, 'base64'),
  });
};

/** An unsigned message whose text travels unencrypted. */
export const unencryptedMessageEvent = (args: {
  messageId: string;
  senderId: string;
  conversationId: string;
  text: string;
}): string => {
  const contents = struct(
    1,
    Buffer.concat([
      struct(1, Buffer.concat([binary(1, args.text), STOP])),
      STOP,
    ])
  );
  const create = Buffer.concat([
    binary(100, Buffer.concat([contents, STOP])),
    STOP,
  ]);
  return event({
    messageId: args.messageId,
    senderId: args.senderId,
    conversationId: args.conversationId,
    detail: Buffer.concat([struct(1, create), STOP]),
  });
};
