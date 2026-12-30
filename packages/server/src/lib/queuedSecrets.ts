/**
 * What a queue item may carry of a caller's credentials: encrypted, and only
 * until the turn it is for starts. An item that starts, or fails, keeps what
 * its queue names, never these.
 */
import { currentToolContext } from './actorAuthority';
import { decryptValue, encryptValue } from './secrets';
import { isStringRecord } from './stringBag';
import type { PinnedToolContext } from './toolContext';
import {
  acceptQueuedToolContext,
  readStoredToolContext,
} from './toolContextCarrier';

/** A `tool_context` in the only form an item stores it: `sealToolContext`. */
export type SealedToolContext = { tool_context: string } | null;

export const sealToolContext = (
  toolContext: Record<string, string> | undefined
): SealedToolContext => {
  const accepted = acceptQueuedToolContext(toolContext);
  return accepted
    ? { tool_context: encryptValue(JSON.stringify(accepted)) }
    : null;
};

/**
 * The value `sealValue` stored. Text that is no JSON throws without quoting it,
 * as the parser's own error would.
 */
export const openValue = (sealed: unknown): unknown => {
  const text = decryptValue(String(sealed));
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('A queued item stores a value it cannot read.');
  }
};

/** Any other value an item may hold only encrypted, such as an authority. */
export const sealValue = (value: unknown): string => {
  return encryptValue(JSON.stringify(value));
};

/** The bag an item stores, or undefined for none. */
export const openToolContext = async (
  payload: Record<string, unknown>
): Promise<PinnedToolContext | undefined> => {
  if (payload.tool_context === undefined) return undefined;
  const bag = openValue(payload.tool_context);
  if (!isStringRecord(bag)) {
    throw new Error('A queued item stores a tool_context it cannot read.');
  }
  return readStoredToolContext(await currentToolContext(bag));
};
