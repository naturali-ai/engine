import { registerSessionContinuationTaker } from './agentContinuation';
import { takeContinuation } from './channelContinuations';
import {
  deliveryRetryDelayMs,
  handleDelivery,
  handleDeliveryFailed,
  handleUndelivered,
  handleUndeliveredFailed,
} from './channelDeliveries';
import { handleErasure } from './channelEraser';
import {
  handleLinkNotice,
  handleLinkNoticeFailed,
  linkNoticeRetryDelayMs,
} from './channelLinkNotice';
import {
  deliveryQueue,
  erasureQueue,
  inboundQueue,
  linkNoticeQueue,
  turnQueue,
  undeliveredQueue,
} from './channelQueueNames';
import {
  handleInbound,
  handleInboundFailed,
  inboundRetryDelayMs,
} from './channelRouting';
import { deliverStoredTurn } from './channelTurnAnswer';
import { handleTurn, handleTurnFailed, turnRetryDelayMs } from './channelTurns';
import { onTurnStoring } from './generatedTurnHook';
import { doublingRetryDelayMs, registerQueue } from './queue';

/** Items one drain claims; a contact waits on each, so none waits long. */
const BATCH = 20;

const worker = {
  batch: () => {
    return BATCH;
  },
  intervalMs: 1000,
  intervalEnv: 'CHANNEL_WORKER_INTERVAL_MS',
  disabledEnv: 'CHANNEL_WORKER_DISABLED',
};

registerQueue({
  queue: inboundQueue,
  handle: handleInbound,
  onFailed: handleInboundFailed,
  retryDelayMs: inboundRetryDelayMs,
  worker,
});
registerQueue({
  queue: turnQueue,
  handle: handleTurn,
  onFailed: handleTurnFailed,
  retryDelayMs: turnRetryDelayMs,
  worker,
});
registerQueue({
  queue: deliveryQueue,
  handle: handleDelivery,
  onFailed: handleDeliveryFailed,
  retryDelayMs: deliveryRetryDelayMs,
  worker,
});
registerQueue({
  queue: undeliveredQueue,
  handle: handleUndelivered,
  onFailed: handleUndeliveredFailed,
  retryDelayMs: doublingRetryDelayMs,
  worker,
});
registerQueue({
  queue: erasureQueue,
  handle: handleErasure,
  retryDelayMs: doublingRetryDelayMs,
  worker,
});
registerQueue({
  queue: linkNoticeQueue,
  handle: handleLinkNotice,
  onFailed: handleLinkNoticeFailed,
  retryDelayMs: linkNoticeRetryDelayMs,
  worker,
});
onTurnStoring(deliverStoredTurn);
registerSessionContinuationTaker(takeContinuation);
