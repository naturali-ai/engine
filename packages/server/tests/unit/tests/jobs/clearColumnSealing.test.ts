// expand-contract: 2026-12-24-sealed-credential-columns
import {
  CLEAR_CREDENTIAL_COLUMNS,
  MIGRATIONS,
} from '@naturali/engine-postgresdb';
import { createMigrationRunner } from '@ttoss/postgresdb';
import { db } from 'src/db';
import { sealClearColumns } from 'src/lib/clearColumnSealing';

import {
  type AgentToolTurn,
  startAgentToolTurn,
} from '../../fixtures/agentToolTurn';
import { secretSentinel } from '../../fixtures/secretSentinel';

/**
 * A release that stores credentials in the clear columns serves beside this
 * one while it deploys: what it wrote is sealed, and the clear value cleared.
 */

const BAG = secretSentinel({ label: 'bag' });

const storedPair = async (publicId: string) => {
  const [rows] = await db.sequelize.query(
    `SELECT tool_context::text AS clear, tool_context_sealed AS sealed
       FROM sessions WHERE public_id = :id`,
    { replacements: { id: publicId } }
  );
  return rows[0] as { clear: string | null; sealed: string | null };
};

describe('Sealing the clear credential columns', () => {
  let turn: AgentToolTurn;
  let agentId: string;

  const createSession = async (): Promise<string> => {
    const session = await turn
      .api()
      .post('/api/v1/sessions')
      .send({ agent_id: agentId });
    expect(session.status).toBe(201);
    return session.body.id;
  };

  const writeClear = async (publicId: string) => {
    await db.sequelize.query(
      'UPDATE sessions SET tool_context = :clear WHERE public_id = :id',
      {
        replacements: { clear: JSON.stringify({ note: BAG }), id: publicId },
      }
    );
  };

  beforeAll(async () => {
    for (const { table, column } of CLEAR_CREDENTIAL_COLUMNS) {
      await db.sequelize.query(
        `ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${column} JSON`
      );
    }
    await createMigrationRunner({
      migrations: MIGRATIONS,
      sequelize: db.sequelize,
      log: () => {
        return undefined;
      },
    }).run({ names: ['2026-12-24-sealed-credential-columns'] });

    turn = await startAgentToolTurn({ prefix: 'sealclear' });
    agentId = await turn.createAgent({});
  });

  afterAll(async () => {
    await turn.close();
  });

  test('a clear value is sealed, cleared, and reads as it was', async () => {
    const publicId = await createSession();
    await writeClear(publicId);

    expect(await sealClearColumns()).toBeGreaterThanOrEqual(1);

    const stored = await storedPair(publicId);
    expect(stored.clear).toBeNull();
    expect(stored.sealed).not.toContain(BAG);
    const row = await db.Session.findOne({
      where: { publicId },
      rejectOnEmpty: true,
    });
    expect(row.toolContext).toEqual({ note: BAG });
  });

  test('a sealed write leaves no clear value behind', async () => {
    const publicId = await createSession();
    await writeClear(publicId);
    const row = await db.Session.findOne({
      where: { publicId },
      rejectOnEmpty: true,
    });

    await row.update({ toolContext: null });

    expect(await storedPair(publicId)).toEqual({ clear: null, sealed: null });
  });

  test('a clear write drops the sealed value it supersedes', async () => {
    const publicId = await createSession();
    await db.Session.update(
      { toolContext: { note: 'sealed' } },
      { where: { publicId } }
    );

    await writeClear(publicId);

    const stored = await storedPair(publicId);
    expect(stored.sealed).toBeNull();
    expect(stored.clear).toContain(BAG);
  });

  test('a table whose clear column is gone is skipped', async () => {
    await db.sequelize.query(
      'ALTER TABLE playbook_executions DROP COLUMN authority CASCADE'
    );

    await expect(sealClearColumns()).resolves.toEqual(expect.any(Number));
  });
});
