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

/** Its inputs take any value, so a rule finds out what it cannot read. */
export const anyValueKind = (name: string): JsonObject => {
  const kind = conformanceKind(name) as JsonObject & { inputs: JsonObject[] };
  const inputs = kind.inputs.map((input) => {
    return { ...input, value: {} };
  });
  return { ...kind, inputs };
};

type Named = { type: string; id: string };

/** A shelf that is filled below 5, by what `meters` say. */
export const levelConfig = (args: {
  subject: string;
  meters?: Named[];
  person: Named;
}): JsonObject => {
  const { subject, meters, person } = args;
  return {
    subject,
    act_at: 4,
    back_at: 10,
    aim_at: 20,
    correct_within: 3600,
    silent_for: 600,
    keeps_gains: false,
    fresh_for: 86_400,
    hold_for: 600,
    max_relapses: 1,
    roles: {
      meter: meters ?? [{ type: 'service', id: 'meter' }],
      executor: [{ type: 'service', id: 'executor' }],
      reviewer: [person],
      provisioner: [person],
    },
  };
};

/** One reading by each of `other:1`, `other:2` and so on. */
export const crowd = async (replacements: {
  project: number;
  subject: string;
  count: number;
  level: number;
}): Promise<void> => {
  await db.sequelize.query(
    `WITH streams AS (
       INSERT INTO observation_streams
         (public_id, project_id, subject, name, observer_identity)
       SELECT 'obs_str_' || substr(md5(:subject || n), 1, 16), :project, :subject,
              'level', 'other:' || n
         FROM generate_series(1, :count) AS n
       RETURNING id, project_id, observer_identity)
     INSERT INTO observations (public_id, project_id, stream_id, stream_seq,
       value, value_salt, value_commitment, observed_at, recorded_at,
       observer_type, observer_id, observer_kind, observer_identity,
       observer_salt, observer_commitment, request_digest)
     SELECT 'obs_crowd' || id, project_id, id, 1,
            jsonb_build_object('level', :level), 's', 'c', now(), now(), 'user',
            observer_identity, 'service', observer_identity, 's', 'c', 'd'
       FROM streams`,
    { replacements }
  );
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
