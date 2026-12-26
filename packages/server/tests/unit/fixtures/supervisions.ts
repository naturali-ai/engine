import fs from 'node:fs';
import path from 'node:path';

import type { JsonObject } from '@naturali/control';
import { db } from 'src/db';
import { wakeSupervision } from 'src/lib/supervisionEvents';
import { loadSupervision } from 'src/lib/supervisions';

import { authenticatedTestClient } from '../testClient';

const KINDS = path.join(__dirname, '../../../../control/conformance/kinds');

export const CONFORMANCE_KINDS = fs.readdirSync(KINDS).map((file) => {
  return path.basename(file, '.json');
});

/** A kind of the conformance kit, which any host decides the same way. */
export const conformanceKind = (name: string): JsonObject => {
  return JSON.parse(fs.readFileSync(path.join(KINDS, `${name}.json`), 'utf-8'));
};

/** Wakes it as the clock does if it is due, or answers null. */
export const wake = async (id: string) => {
  return wakeSupervision({ supervision: await loadSupervision(id) });
};

/** Puts its time in the past, where no trigger sees it. */
export const makeDue = async (id: string): Promise<void> => {
  await db.sequelize.transaction(async (transaction) => {
    await db.sequelize.query(
      'SET LOCAL session_replication_role = replica;' +
        ' UPDATE supervisions SET next_wake_at = created_at' +
        ' WHERE public_id = :id',
      { replacements: { id }, transaction }
    );
  });
};

/** Sends the clock now, whether or not it is time. */
export const sendAsHost = async ({ id }: { id: string }) => {
  await makeDue(id);
  const woken = await wake(id);
  if (!woken) throw new Error(`${id} was not woken`);
  return woken;
};

/** A key an admin says is held by `service`. */
export const createServiceKey = async (args: {
  adminToken: string;
  projectId: string;
  service: string;
}): Promise<{ id: string; key: string }> => {
  const { adminToken, projectId, service } = args;
  const res = await authenticatedTestClient(adminToken)
    .post('/api/v1/api-keys')
    .send({ name: `key of ${service}`, project_id: projectId, service });
  expect({ status: res.status, service: res.body.service }).toEqual({
    status: 201,
    service,
  });
  return res.body;
};
