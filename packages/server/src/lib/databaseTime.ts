import { db } from '../db';
import type { Transaction } from './dbTransaction';

/** The time in the database, to the millisecond. */
export const DATABASE_NOW = `date_trunc('milliseconds', clock_timestamp())`;

/** Read once the lock is held, so a wait does not make a time old. */
export const databaseNow = async (transaction: Transaction): Promise<Date> => {
  const [rows] = await db.sequelize.query(`SELECT ${DATABASE_NOW} AS now`, {
    transaction,
  });
  return (rows as [{ now: Date }])[0].now;
};
