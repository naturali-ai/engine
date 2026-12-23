import crypto from 'node:crypto';

import { secretSentinel } from '../secretSentinel';
import type { ApiRequest, ProviderApi } from './providerPayload';

/** Meta's Graph API as the WhatsApp kind calls it, from its documentation. */

export const WHATSAPP_APP_SECRET = secretSentinel({ label: 'wa-app' });
export const WHATSAPP_VERIFY_TOKEN = 'wa-verify-token';
/** What the exchange of a signup code answers. */
export const EXCHANGED_TOKEN = secretSentinel({ label: 'wa-exchanged' });
/** The business account that owns every number. */
export const OWNER_WABA = '104444444444444';

/** The form Meta signs: every non-ASCII UTF-16 unit as a lowercase `\uXXXX`. */
export const metaEscaped = (raw: string): string => {
  return raw.replace(/[\u0080-\uffff]/g, (unit) => {
    return `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
};

/** The headers Meta sends a delivery with. */
export const metaHeaders = (
  body: string,
  secret = WHATSAPP_APP_SECRET
): Record<string, string> => {
  const signature = crypto
    .createHmac('sha256', secret)
    .update(metaEscaped(body))
    .digest('hex');
  return { 'x-hub-signature-256': `sha256=${signature}` };
};

/** The method and the last step of the path, an id written `{id}`. */
const methodOf = ({ path, verb }: ApiRequest): string => {
  const leaf = path.split('/').at(-1) ?? '';
  return `${verb} ${/^\d+$/.test(leaf) ? '{id}' : leaf}`;
};

const ANSWERS: Record<string, (request: ApiRequest) => object> = {
  'GET access_token': () => {
    return { access_token: EXCHANGED_TOKEN, token_type: 'bearer' };
  },
  'GET {id}': ({ path, query }) => {
    return {
      id: path.slice(1),
      display_phone_number: '+55 11 90000-0001',
      verified_name: 'Acme Suporte',
      platform_type: 'CLOUD_API',
      ...(query.fields?.includes('health_status') && {
        health_status: {
          entities: [
            { entity_type: 'PHONE_NUMBER', id: path.slice(1) },
            { entity_type: 'WABA', id: OWNER_WABA },
          ],
        },
      }),
    };
  },
  'POST messages': () => {
    return { messaging_product: 'whatsapp', messages: [{ id: 'wamid.sent' }] };
  },
};

export const graphApi: ProviderApi = {
  env: (url) => {
    return {
      WHATSAPP_APP_ID: '900000000000009',
      WHATSAPP_APP_SECRET,
      WHATSAPP_VERIFY_TOKEN,
      WHATSAPP_GRAPH_URL: url,
    };
  },
  methodOf,
  answer: (request) => {
    return {
      body: ANSWERS[methodOf(request)]?.(request) ?? { success: true },
    };
  },
};
