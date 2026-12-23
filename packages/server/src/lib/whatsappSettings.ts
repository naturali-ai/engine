import { DomainError } from '../errors';

/** What a caller may send of a WhatsApp channel, before Meta is asked. */

const SOURCES = ['byot', 'embedded_signup'] as const;

type CredentialSource = (typeof SOURCES)[number];

export type WhatsappSettings = {
  phoneNumberId: string;
  wabaId: string | null;
  /** Whose app the token belongs to: its owner's, or the deployment's. */
  source: CredentialSource;
};

/** A token, or a signup's code that is traded for one. */
export type WhatsappCredentials = { pin: string | null } & (
  { accessToken: string; code: null } | { accessToken: null; code: string }
);

/** The last two are Meta's answer: a read shows them, so a write may repeat them. */
const CONFIG_KEYS = [
  'phone_number_id',
  'waba_id',
  'credential_source',
  'display_phone_number',
  'verified_name',
];

const SIGNUP_KEYS = ['code', 'pin'];

const CREDENTIAL_KEYS = ['access_token', ...SIGNUP_KEYS];

const invalid = (args: { field: string; why: string }): DomainError => {
  return new DomainError(
    'VALIDATION_FAILED',
    `\`${args.field}\` ${args.why}.`,
    {
      field: args.field,
    }
  );
};

/** The texts of a bag, refusing a key it has no use for; an empty one is absent. */
const readTexts = (args: {
  bag: Record<string, unknown>;
  name: 'config' | 'credentials';
  keys: readonly string[];
}): Map<string, string> => {
  const texts = new Map<string, string>();
  for (const [key, value] of Object.entries(args.bag)) {
    const field = `${args.name}.${key}`;
    if (!args.keys.includes(key)) {
      throw invalid({ field, why: 'is not one a whatsapp channel reads' });
    }
    if (value === null || value === undefined || value === '') continue;
    if (typeof value !== 'string') {
      throw invalid({ field, why: 'must be a string' });
    }
    texts.set(key, value);
  }
  return texts;
};

const isSource = (value: string): value is CredentialSource => {
  return SOURCES.some((source) => {
    return source === value;
  });
};

/** Meta's ids are digits; an alias such as `me` names whoever holds the token. */
const readId = (args: {
  texts: Map<string, string>;
  key: string;
}): string | null => {
  const id = args.texts.get(args.key) ?? null;
  if (id === null || /^\d+$/.test(id)) return id;
  throw invalid({
    field: `config.${args.key}`,
    why: 'must be Meta’s id, digits',
  });
};

export const readWhatsappSettings = (
  config: Record<string, unknown>
): WhatsappSettings => {
  const texts = readTexts({ bag: config, name: 'config', keys: CONFIG_KEYS });
  const phoneNumberId = readId({ texts, key: 'phone_number_id' });
  if (phoneNumberId === null) {
    throw invalid({ field: 'config.phone_number_id', why: 'is required' });
  }
  const source = texts.get('credential_source') ?? 'byot';
  if (!isSource(source)) {
    throw invalid({
      field: 'config.credential_source',
      why: 'must be `byot` or `embedded_signup`',
    });
  }
  const wabaId = readId({ texts, key: 'waba_id' });
  if (source === 'embedded_signup' && wabaId === null) {
    throw invalid({
      field: 'config.waba_id',
      why: 'is required for `embedded_signup`',
    });
  }
  return { phoneNumberId, wabaId, source };
};

export const readWhatsappCredentials = (args: {
  settings: WhatsappSettings;
  credentials: Record<string, unknown>;
}): WhatsappCredentials => {
  const texts = readTexts({
    bag: args.credentials,
    name: 'credentials',
    keys: CREDENTIAL_KEYS,
  });
  const accessToken = texts.get('access_token');
  const code = texts.get('code');
  const pin = texts.get('pin') ?? null;
  const signupOnly = SIGNUP_KEYS.find((key) => {
    return texts.has(key);
  });
  if (args.settings.source === 'byot' && signupOnly !== undefined) {
    throw invalid({
      field: `credentials.${signupOnly}`,
      why: 'is read for `credential_source: embedded_signup` alone',
    });
  }
  if (pin !== null && !/^\d{6}$/.test(pin)) {
    throw invalid({ field: 'credentials.pin', why: 'must be 6 digits' });
  }
  if (accessToken !== undefined && code !== undefined) {
    throw invalid({
      field: 'credentials.code',
      why: 'and `credentials.access_token` are not sent together',
    });
  }
  if (accessToken !== undefined) return { accessToken, code: null, pin };
  if (code !== undefined) return { accessToken: null, code, pin };
  throw invalid({ field: 'credentials.access_token', why: 'is required' });
};
