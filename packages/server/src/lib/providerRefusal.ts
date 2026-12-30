/** What a provider says of a call it refused, as an error's `meta` serves it. */

const MAX_WORDS_LENGTH = 300;

/** A phone number or an account id: longer than any provider's error code. */
const LONG_NUMBER = /\+?\d(?:[\s().-]{0,3}\d){6,}/g;

export type ProviderWords = {
  /** The provider's own error code. */
  code: string | null;
  message: string | null;
};

/** The provider's words without the call's credential or a contact's number. */
export const providerWords = (args: {
  code: string | null;
  message: string | null;
  /** What the call carried that an answer may echo. */
  secret: string;
}): ProviderWords => {
  const { code, message, secret } = args;
  const kept = secret ? message?.replaceAll(secret, '[redacted]') : message;
  return {
    code,
    message:
      kept?.replace(LONG_NUMBER, '[number]').slice(0, MAX_WORDS_LENGTH) || null,
  };
};

/** `said` is `null` only where the provider gave no answer to read. */
export const providerMeta = (args: {
  status: number | null;
  said: ProviderWords | null;
}) => {
  return {
    provider_status: args.status,
    provider_code: args.said?.code ?? null,
    provider_message: args.said?.message ?? null,
  };
};
