import net from 'node:net';

import { db } from 'src/db';

import { readTestDatabaseConnection, withAdminClient } from '../testDatabase';
import { pollFor } from './poll';

/** The limit the server asks for, and one of the same length for a test. */
const LIMIT = `'idle_in_transaction_session_timeout', '30s'`;
const SHORT_LIMIT = `'idle_in_transaction_session_timeout', '1s '`;

/** Every connection of the pool ends, so the next ones are made anew. */
const reconnect = async (name: string): Promise<void> => {
  const connection = readTestDatabaseConnection();
  await withAdminClient({
    connection,
    run: async (client) => {
      await client.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname = $1`,
        [name]
      );
    },
  });
  await pollFor({
    read: () => {
      return db.sequelize.query('SELECT 1').catch(() => {
        return null;
      });
    },
    pick: (answer) => {
      return answer ?? undefined;
    },
  });
};

/**
 * Puts a proxy between the pool and the database that can end a connection in
 * silence: the statement arrives, and neither end hears of the other again.
 */
export const silentConnections = async () => {
  const { host, port } = readTestDatabaseConnection();
  const [rows] = await db.sequelize.query('SELECT current_database() AS name');
  const [{ name }] = rows as { name: string }[];
  const silenced: { text: string; done: () => void }[] = [];
  const sockets = new Set<net.Socket>();

  const proxy = net.createServer((client) => {
    const database = net.connect(port, host);
    let isSilent = false;
    for (const socket of [client, database]) {
      sockets.add(socket);
      socket.on('error', () => {});
    }
    client.on('data', (data) => {
      const text = data.toString('latin1').replace(LIMIT, SHORT_LIMIT);
      database.write(text, 'latin1');
      const at = silenced.findIndex((each) => {
        return text.includes(each.text);
      });
      if (at < 0) return;
      isSilent = true;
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
  await reconnect(name);

  return {
    /** Resolves once a connection sent `text` and went silent. */
    silenceNext: (text: string): Promise<void> => {
      return new Promise((done) => {
        silenced.push({ text, done });
      });
    },
    close: async (): Promise<void> => {
      through({ host, port });
      for (const socket of sockets) socket.destroy();
      proxy.close();
      await reconnect(name);
    },
  };
};
