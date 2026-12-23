import { DomainError } from '../errors';

/** Where a provider sends one kind's messages; each channel's is under it. */
export const channelHookPrefix = (args: { kind: string }): string => {
  const base = process.env.NATURALI_ENGINE_BASE_URL;
  if (!base) {
    throw new DomainError(
      'CHANNEL_KIND_NOT_CONFIGURED',
      `A ${args.kind} channel needs NATURALI_ENGINE_BASE_URL, the public URL its provider sends messages to.`,
      { setting: 'NATURALI_ENGINE_BASE_URL' }
    );
  }
  return `${base.replace(/\/+$/, '')}/hooks/channels/${args.kind}/`;
};
