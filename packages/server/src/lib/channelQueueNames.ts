import { DELIVERY_ATTEMPTS } from './channelPost';
import { generationLeaseTtlMs } from './generationSegment';
import type { Queue } from './queue';

/** A worker silent this long over an event or a post is taken for dead. */
const LEASE_TTL_MS = 60_000;

const leaseTtlMs = (): number => {
  return LEASE_TTL_MS;
};

/** Reads each stored event and decides what answers it, in the order received. */
export const inboundQueue = {
  name: 'channel_inbound',
  attempts: 5,
  onInterrupted: 'repeat',
  leaseTtlMs,
} satisfies Queue;

/**
 * Runs the turns: one at a time per conversation, its thread. Its lease lapses
 * with the generation's, so a dead worker's turn is taken over whole.
 */
export const turnQueue = {
  name: 'channel_turns',
  attempts: 3,
  onInterrupted: 'repeat',
  leaseTtlMs: generationLeaseTtlMs,
} satisfies Queue;

/** Posts the answers: in order per place, its thread. */
export const deliveryQueue = {
  name: 'channel_deliveries',
  attempts: DELIVERY_ATTEMPTS,
  onInterrupted: 'repeat',
  leaseTtlMs,
} satisfies Queue;

/**
 * Matches a provider's report of an undelivered post to its answer. Looked for
 * again while an answer of the channel is posting, which records its message
 * ids only once the provider returns them.
 */
export const undeliveredQueue = {
  name: 'channel_undelivered',
  attempts: 8,
  onInterrupted: 'repeat',
  leaseTtlMs,
} satisfies Queue;

/** Deletes what a channel or an address held of a person, until it is gone. */
export const erasureQueue = {
  name: 'channel_erasures',
  attempts: 'unlimited',
  onInterrupted: 'repeat',
  leaseTtlMs,
} satisfies Queue;

/** Tells an account's owner of a chat linked to it. */
export const linkNoticeQueue = {
  name: 'channel_link_notices',
  attempts: 14,
  onInterrupted: 'repeat',
  leaseTtlMs,
} satisfies Queue;
