import { loggableError } from './loggableError';

/**
 * The points where an event can still be lost: before it is stored, once the
 * attempts of its stored item end, and in an in-process follower. A failure
 * there is never silent.
 */
export type EventDropStage =
  | 'project_lookup'
  | 'record_lookup'
  | 'placement'
  | 'event_store'
  | 'event_dispatch'
  | 'activity_write'
  | 'memory_rule_dispatch'
  | 'playbook_execution_settle';

const droppedEvents = new Map<EventDropStage, number>();

/**
 * Records an event the pipeline could not recover.
 *
 * Logged through `console.error` rather than `log`: `debug` output is disabled
 * in production, so a `debug`-only line would leave silent loss silent (`db.ts`
 * makes the same call for the same reason).
 */
export const recordDroppedEvent = (args: {
  stage: EventDropStage;
  type: string;
  resourceId: string;
  error: unknown;
}): void => {
  droppedEvents.set(args.stage, (droppedEvents.get(args.stage) ?? 0) + 1);
  // eslint-disable-next-line no-console
  console.error(
    `event dropped at ${args.stage}: ${args.type} (${args.resourceId})`,
    loggableError(args.error)
  );
};

/** How many events this process has dropped at a stage. */
export const droppedEventCount = (args: { stage: EventDropStage }): number => {
  return droppedEvents.get(args.stage) ?? 0;
};
