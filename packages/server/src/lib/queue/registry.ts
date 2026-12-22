import type { Queue, QueueConsumer } from './types';

const consumers = new Map<string, QueueConsumer>();

/**
 * Declares what runs a queue, at module load. `lib/queues.ts` imports each
 * module that registers one, so every process running the worker runs it.
 */
export const registerQueue = (consumer: QueueConsumer): void => {
  const { name } = consumer.queue;
  if (consumers.has(name)) {
    throw new Error(`Queue '${name}' is already registered.`);
  }
  consumers.set(name, consumer);
};

export const registeredConsumers = (): QueueConsumer[] => {
  return [...consumers.values()];
};

export const consumerOf = (queue: Queue): QueueConsumer => {
  const consumer = consumers.get(queue.name);
  if (!consumer) throw new Error(`Queue '${queue.name}' is not registered.`);
  return consumer;
};
