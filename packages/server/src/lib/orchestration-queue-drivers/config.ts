import { DomainError } from '../../errors';
import type { QueueDriverName } from './types';

const DRIVER_NAMES: readonly QueueDriverName[] = ['postgres', 'sqs'];

/**
 * The configured driver name. Postgres is the default so a deployment that
 * never sets the variable needs no other infrastructure; an unrecognized value is a
 * hard error rather than a silent fallback — running the wrong queue is worse
 * than refusing to start.
 */
export const queueDriverName = (): QueueDriverName => {
  const configured = process.env.ORCHESTRATION_QUEUE_DRIVER;
  if (!configured) return 'postgres';
  if (!DRIVER_NAMES.includes(configured as QueueDriverName)) {
    throw new DomainError(
      'QUEUE_DRIVER_MISCONFIGURED',
      `Unknown ORCHESTRATION_QUEUE_DRIVER '${configured}'. Expected one of: ${DRIVER_NAMES.join(', ')}.`
    );
  }
  return configured as QueueDriverName;
};

const DEFAULT_TASK_LEASE_TTL_MS = 60_000; // 1 minute

/**
 * How long a claimed task's lease is valid before it may be redelivered — the
 * lease TTL every driver honours (`lease_expires_at` on Postgres, the message's
 * visibility timeout on SQS). It only needs to exceed the time driving a run to
 * its next resting point takes; a worker that finishes acks the task well
 * before then. Configurable via `ORCHESTRATION_TASK_LEASE_TTL_MS`.
 */
export const taskLeaseTtlMs = (): number => {
  const configured = Number(process.env.ORCHESTRATION_TASK_LEASE_TTL_MS);
  return Number.isFinite(configured) && configured > 0
    ? configured
    : DEFAULT_TASK_LEASE_TTL_MS;
};
