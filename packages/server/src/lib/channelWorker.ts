import { registerSessionContinuationTaker } from './agentContinuation';
import { takeContinuation } from './channelContinuations';
import {
  deliveryRetryDelayMs,
  handleDelivery,
  handleDeliveryFailed,
} from './channelDeliveries';
import { deliveryQueue, inboundQueue, turnQueue } from './channelQueueNames';
import {
  handleInbound,
  handleInboundFailed,
  inboundRetryDelayMs,
} from './channelRouting';
import { deliverStoredTurn } from './channelTurnAnswer';
import { handleTurn, handleTurnFailed, turnRetryDelayMs } from './channelTurns';
import { onTurnStoring } from './generatedTurnHook';
import { isModuleBuiltIn } from './optionalModules';
import { registerQueue } from './queue';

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

// Off, the module is not built in: it claims no queue, turn or continuation.
if (isModuleBuiltIn('channels')) {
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
  onTurnStoring(deliverStoredTurn);
  registerSessionContinuationTaker(takeContinuation);
}
