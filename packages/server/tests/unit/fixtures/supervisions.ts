import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { JsonObject, Kind } from '@naturali/control';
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

type Named = { type: string; id: string };

/** A shelf that restocks below 5, by what `meters` say. */
export const restockConfig = (args: {
  subject: string;
  meters?: Named[];
  person: Named;
}): JsonObject => {
  const { subject, meters, person } = args;
  return {
    subject,
    min: 5,
    restock_level: 10,
    target: 20,
    lead_time: 3600,
    max_silence: 600,
    roles: {
      meter: meters ?? [{ type: 'service', id: 'meter' }],
      buyer: [{ type: 'service', id: 'buyer' }],
      reviewer: [person],
      provisioner: [person],
    },
  };
};

/** One thing that happens on a path, and what is then decided. */
export type Step = {
  observes?: { stream_id: string; ago: number; value: JsonObject };
  withdraws?: { stream_id: string };
  sends?: { type: string; input: JsonObject; by: string };
  takes?: JsonObject;
  clock?: true;
  wait?: number;
  reason?: string;
  state?: string;
  pending?: JsonObject | null;
};

/** A path to each decision of the kind, that any host repeats. */
export const conformancePaths = (
  name: string
): { kind: Kind; config: JsonObject; paths: Record<string, Step[]> } => {
  const file = path.join(KINDS, '../paths', `${name}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf-8'));
};

/** Wakes it as the clock does if it is due, or answers null. */
export const wake = async (id: string) => {
  return wakeSupervision({ supervision: await loadSupervision(id) });
};

/** Changes the supervision, or all of them, where no trigger sees it. */
export const setBehind = async (change: string, id?: string): Promise<void> => {
  await db.sequelize.transaction(async (transaction) => {
    await db.sequelize.query(
      `SET LOCAL session_replication_role = replica;
       UPDATE supervisions SET ${change}
        WHERE public_id = COALESCE(:id, public_id)`,
      { replacements: { id: id ?? null }, transaction }
    );
  });
};

/** Puts its time in the past. */
export const makeDue = (id: string): Promise<void> => {
  return setBehind('next_wake_at = created_at', id);
};

/**
 * Closes all, for the end of a test: one that acted comes due again a second
 * later, in the middle of the next test.
 */
export const closeSupervisions = (): Promise<void> => {
  return setBehind('closed_at = COALESCE(closed_at, now())');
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

const AUDIT_CLI = path.join(__dirname, '../../../../control/dist/audit.mjs');

type Verdict = { code: number | string | undefined; said: string };

/** The verdict of the audit that ships with the kernel, on a file alone. */
export const auditOutside = async (text: string): Promise<Verdict> => {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'supervision-'));
  const file = path.join(dir, 'supervision.ndjson');
  await fs.promises.writeFile(file, text);
  try {
    return await new Promise((resolve) => {
      execFile(process.execPath, [AUDIT_CLI, file], (error, out, err) => {
        const said = (out || err).trim().replace(file, 'it');
        resolve({ code: error?.code ?? 0, said });
      });
    });
  } finally {
    await fs.promises.rm(dir, { recursive: true });
  }
};
