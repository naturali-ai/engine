import net from 'node:net';

import { db } from 'src/db';

import { readTestDatabaseConnection } from '../testDatabase';

/** The limit the server asks for, and one of the same length for a test. */
const LIMIT = `'idle_in_transaction_session_timeout', '30s'`;
const SHORT_LIMIT = `'idle_in_transaction_session_timeout', '1s '`;

/**
 * The next connections are made anew. All are taken first, so that none is ended
 * while it opens, when nobody listens to its error yet.
 */
const reconnect = async (): Promise<void> => {
  const { connectionManager, options } = db.sequelize;
  const all = await Promise.all(
    Array.from({ length: options.pool?.max ?? 5 }, () => {
      return connectionManager.getConnection({ type: 'write' });
    })
  );
  for (const each of all) await connectionManager.destroyConnection(each);
};

/**
 * Puts a proxy between the pool and the database that can end a connection in
 * silence: the statement arrives, and neither end hears of the other again.
 */
export const silentConnections = async () => {
  const { host, port } = readTestDatabaseConnection();
  const silenced: { text: string; done: () => void }[] = [];
  const silent = new Set<net.Socket>();

  const proxy = net.createServer((client) => {
    const database = net.connect(port, host);
    let isSilent = false;
    for (const socket of [client, database]) {
      socket.on('error', () => {});
    }
    client.on('data', (data) => {
      if (isSilent) return;
      const text = data.toString('latin1').replace(LIMIT, SHORT_LIMIT);
      database.write(text, 'latin1');
      const at = silenced.findIndex((each) => {
        return text.includes(each.text);
      });
      if (at < 0) return;
      isSilent = true;
      silent.add(client);
      silenced.splice(at, 1)[0].done();
    });
    database.on('data', (data) => {
      if (!isSilent) client.write(data);
    });
    client.on('close', () => {
      database.destroy();
    });
    database.on('close', () => {
      if (!isSilent) client.destroy();
    });
  });
  await new Promise<void>((resolve) => {
    proxy.listen(0, '127.0.0.1', resolve);
  });

  const through = (to: { host: string; port: number }) => {
    const hook = 'silentConnections';
    db.sequelize.removeHook('beforeConnect', hook);
    db.sequelize.addHook('beforeConnect', hook, (config) => {
      Object.assign(config, to);
    });
  };
  const { port: proxyPort } = proxy.address() as net.AddressInfo;
  through({ host: '127.0.0.1', port: proxyPort });
  await reconnect();

  return {
    /** Resolves once a connection sent `text` and went silent. */
    silenceNext: (text: string): Promise<void> => {
      return new Promise((done) => {
        silenced.push({ text, done });
      });
    },
    close: async (): Promise<void> => {
      through({ host, port });
      for (const socket of silent) socket.destroy();
      await reconnect();
      proxy.close();
    },
  };
};
