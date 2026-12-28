import type { ChannelDefinition } from './channelDefinition';
import { withFootnotes } from './channelFootnotes';
import { lastCharacters } from './maskedContact';
import { textAt } from './providerPayload';
import { whatsappConnection } from './whatsappConnection';
import { downloadMedia, postMessage } from './whatsappMessaging';
import { parseWhatsappMessage, whatsappWebhook } from './whatsappWebhook';

/**
 * WhatsApp numbers on the Cloud API. Every channel's messages arrive at the one
 * webhook of the deployment's Meta app, whose secret signs them.
 */
export const whatsappChannel: ChannelDefinition = {
  kind: 'whatsapp',
  title: 'WhatsApp',
  isAvailable: () => {
    return Boolean(process.env.WHATSAPP_APP_SECRET);
  },
  textLimit: 4096,
  render: withFootnotes,
  formatting: 'whatsapp_markup',
  surfaces: [
    {
      name: 'dm',
      title: 'Direct message',
      audience: 'one',
      place: { prefix: 'dm', pattern: /^\d+$/ },
      conversation: { by: 'place' },
      prepare: ({ target, text }) => {
        return [
          {
            messaging_product: 'whatsapp',
            to: target.place,
            type: 'text',
            text: { body: text },
          },
        ];
      },
      post: postMessage,
      downloadMedia,
    },
  ],
  predicates: [],
  configKeys: [],
  transports: [whatsappWebhook],
  parse: parseWhatsappMessage,
  composeUrl: ({ config, text }) => {
    const shown = textAt({ value: config, key: 'display_phone_number' });
    const digits = shown?.replace(/\D/g, '');
    if (!digits) return null;
    return `https://wa.me/${digits}?text=${encodeURIComponent(text)}`;
  },
  maskContact: lastCharacters,
  connection: whatsappConnection('whatsapp'),
};
