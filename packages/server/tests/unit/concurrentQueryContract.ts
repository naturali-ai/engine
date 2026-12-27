import { Client } from 'pg';

/**
 * Whether `client` is still running a query or holds one waiting: the client
 * of a transaction, when one of its queries has not answered yet.
 */
const isBusy = (client: Client): boolean => {
  const queue: unknown = Reflect.get(client, '_queryQueue');
  return (
    Reflect.get(client, '_activeQuery') != null ||
    (Array.isArray(queue) && queue.length > 0)
  );
};

/**
 * Fails the test during which a query is sent on a pg client that is still
 * running one: pg 9 refuses it, and pg 8 warns only from the third. Every
 * query of a transaction runs on its one client, so they run one after
 * another, never under `Promise.all`.
 */
export const installConcurrentQueryContract = (): void => {
  const findings: string[] = [];
  const send: unknown = Client.prototype.query;

  Object.defineProperty(Client.prototype, 'query', {
    configurable: true,
    writable: true,
    value: function query(this: Client, ...args: unknown[]) {
      if (isBusy(this)) {
        findings.push(
          new Error('A query was sent on a busy pg client').stack ?? ''
        );
      }
      if (typeof send !== 'function') throw new Error('pg has no query');
      return Reflect.apply(send, this, args);
    },
  });

  const report = () => {
    const reported = findings.splice(0);
    if (reported.length > 0) {
      throw new Error(
        `Concurrent queries on one pg client:\n${reported.join('\n\n')}`
      );
    }
  };

  afterEach(report);

  afterAll(() => {
    Object.defineProperty(Client.prototype, 'query', {
      configurable: true,
      writable: true,
      value: send,
    });
    report();
  });
};
