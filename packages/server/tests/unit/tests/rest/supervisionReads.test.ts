import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { digest, type JsonObject, type Sender } from '@naturali/control';
import { load } from 'js-yaml';
import { db } from 'src/db';
import {
  auditSupervision,
  exportSupervision,
} from 'src/lib/supervisionHistory';
import { previewEvent } from 'src/lib/supervisionPreview';
import { loadSupervision } from 'src/lib/supervisions';
import type { Response } from 'supertest';

import {
  createScopedPrincipal,
  setupProjectWithUsers,
} from '../../fixtures/bootstrap';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { pollFor } from '../../fixtures/poll';
import {
  conformanceKind,
  createServiceKey,
  sendAsHost,
} from '../../fixtures/supervisions';
import { authenticatedTestClient } from '../../testClient';

const ACTIONS = [
  'supervisions:PublishSupervisionKind',
  'supervisions:CreateSupervision',
  'supervisions:ListSupervisions',
  'supervisions:GetSupervision',
  'supervisions:SubmitSupervisionEvent',
  'supervisions:PreviewSupervisionEvent',
  'supervisions:ListSupervisionRecords',
  'supervisions:AuditSupervision',
  'supervisions:ExportSupervision',
  'supervisions:CreateActionStop',
  'supervisions:ReleaseActionStop',
];

const AUDIT_CLI = path.join(__dirname, '../../../../../control/dist/audit.mjs');

const SPEC = path.join(
  __dirname,
  '../../../../src/rest/openapi/v1/supervisions.yaml'
);

type Diverged = NonNullable<
  Awaited<ReturnType<typeof auditSupervision>>['diverged']
>;

/** Every reason an audit gives, held complete by its type. */
const DIVERGENCES: Record<Diverged['reason'], true> = {
  sequence: true,
  chain: true,
  input: true,
  sender: true,
  decision: true,
  memory: true,
  record: true,
  head: true,
  kind: true,
  supervision: true,
};

type Answered = Pick<Awaited<ReturnType<typeof sendAsHost>>, 'record'>;
type Answer = Pick<Response, 'body' | 'status' | 'text' | 'headers'>;

const codeOf = ({ status, body }: Answer) => {
  return { status, code: body.error?.code };
};

/** Of `supervisions`: what no record changes. */
const NOT_FOLDED = [
  'id',
  'public_id',
  'project_id',
  'kind_version_id',
  'config',
  'config_salt',
  'config_digest',
  'creator',
  'creator_salt',
  'created_at',
  'head',
  'wake_attempted_at',
];

/** Every other column, and what it is not in a supervision that ordered. */
const FOLDED = {
  kind_key: `'other'`,
  subject: `'other'`,
  generation: 'generation + 1',
  memory: `jsonb_set(memory::jsonb, '{state}', '"normal"')`,
  last_evaluated_at: `last_evaluated_at + interval '1 second'`,
  status: `'OK'`,
  changed_generation: '0',
  last_action_generation: '2',
  last_settle_generation: '1',
  action_until: `action_until + interval '1 second'`,
  review_generation: '1',
  stuck_generation: '1',
  held: 'true',
  next_wake_at: `next_wake_at + interval '100 years'`,
  seen_by_clock: `'{}'`,
  seen_count: '9',
  closed_at: 'last_evaluated_at',
};

const CANCELLED = { outcome: 'cancelled', note: 'the supplier closed' };

let seq = 0;

/** The verdict of the audit that ships with the kernel, on a file alone. */
const auditOutside = async (lines: string[]): Promise<string> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'supervision-'));
  const file = path.join(dir, 'supervision.ndjson');
  await fs.writeFile(file, lines.join('\n'));
  try {
    return await new Promise((resolve) => {
      execFile(process.execPath, [AUDIT_CLI, file], (_error, out, err) => {
        resolve((out || err).trim());
      });
    });
  } finally {
    await fs.rm(dir, { recursive: true });
  }
};

describe('Reading supervisions', () => {
  let projectId: string;
  let adminToken: string;
  let noPermToken: string;
  /** Provisions; Ana reviews. */
  let ops: { token: string; id: string };
  let ana: { token: string; id: string };
  let meterKey: string;

  const person = async (username: string, actions = ACTIONS) => {
    const token = await createScopedPrincipal({
      adminToken,
      projectId,
      username,
      actions,
    });
    return { token, id: String(decodeJwtClaims(token).publicId) };
  };

  const post = async (
    route: string,
    body: object,
    token = ops.token
  ): Promise<Answer> => {
    return authenticatedTestClient(token).post(`/api/v1${route}`).send(body);
  };

  const get = async (
    route: string,
    query: object = {},
    token = ops.token
  ): Promise<Answer> => {
    return authenticatedTestClient(token).get(`/api/v1${route}`).query(query);
  };

  const done = async (answer: Promise<Answer>) => {
    const { status, body } = await answer;
    expect({ ok: status < 300, error: body.error }).toEqual({ ok: true });
    return body;
  };

  beforeAll(async () => {
    const setup = await setupProjectWithUsers({
      prefix: 'supervisionreads',
      policyActions: ACTIONS,
    });
    ({ projectId, adminToken } = setup);
    noPermToken = setup.noPermToken as string;
    ops = await person('supreadsops');
    ana = await person('supreadsana');
    const { key } = await createServiceKey({
      adminToken,
      projectId,
      service: 'meter',
    });
    meterKey = key;
    for (const name of ['restock', 'four-eyes']) {
      const content = conformanceKind(name);
      await done(
        post('/supervision-kinds', { project_id: projectId, content })
      );
    }
  }, 60_000);

  const measure = async (subject: string, value: unknown) => {
    const body = {
      project_id: projectId,
      subject,
      name: 'stock.level',
      value,
      observed_at: new Date().toISOString(),
      valid_until: '2100-01-01T00:00:00.000Z',
    };
    await done(post('/observations', body, meterKey));
  };

  /** A store with one item left, so the next tick orders 19 of them. */
  const lowStore = async (config: object = {}) => {
    seq += 1;
    const subject = `store:${seq}`;
    const { id } = await done(
      post('/supervisions', {
        project_id: projectId,
        kind: { key: 'restock', version: 1 },
        config: {
          subject,
          min: 5,
          restock_level: 10,
          target: 20,
          lead_time: 3600,
          max_silence: 600,
          roles: {
            meter: [{ type: 'service', id: 'meter' }],
            buyer: [{ type: 'service', id: 'buyer' }],
            reviewer: [{ type: 'user', id: ana.id }],
            provisioner: [{ type: 'user', id: ops.id }],
          },
          ...config,
        },
      })
    );
    await measure(subject, { qty: 1 });
    return { id: id as string, subject };
  };

  const read = async (id: string) => {
    return done(get(`/supervisions/${id}`));
  };

  const settle = async (id: string, expected_generation: number) => {
    seq += 1;
    const event = {
      id: `settle-${seq}`,
      type: 'settle',
      input: CANCELLED,
    };
    const sent = { event, expected_generation };
    return done(post(`/supervisions/${id}/events`, sent, ana.token));
  };

  const stop = async (project = projectId, token = ops.token) => {
    const body = { project_id: project, reason: 'wrong prices' };
    return (await done(post('/action-stops', body, token))).id as string;
  };
  const release = (id: string) => {
    return done(post(`/action-stops/${id}/release`, {}));
  };

  /** Which of the two filters answer the supervision, by the value asked. */
  const listedAs = async (subject: string) => {
    const found = async (filter: string) => {
      const { data } = await done(
        get('/supervisions', { subject, [filter]: 'true' })
      );
      const { data: others } = await done(
        get('/supervisions', { subject, [filter]: 'false' })
      );
      expect(data.length + others.length).toBe(1);
      return data.length === 1;
    };
    return {
      pending: await found('pending_action'),
      person: await found('needs_person'),
    };
  };

  /** Writes what no trigger lets the application write. */
  const behindTheApplication = async (sql: string, id: string) => {
    await db.sequelize.transaction(async (transaction) => {
      await db.sequelize.query(`SET LOCAL session_replication_role = replica`, {
        transaction,
      });
      await db.sequelize.query(sql, { replacements: { id }, transaction });
    });
  };

  describe('what is to be done', () => {
    test('an action, from its decision until it is stopped for good', async () => {
      const { id, subject } = await lowStore();
      expect(await read(id)).toMatchObject({
        pending_action: null,
        needs_person: null,
      });

      const { record } = await sendAsHost({ id });
      const { evaluated_at } = record.record;
      expect((await read(id)).pending_action).toEqual({
        generation: 1,
        action: record.action,
        until: new Date(Date.parse(evaluated_at) + 3_600_000).toISOString(),
      });
      expect(await listedAs(subject)).toEqual({ pending: true, person: false });

      const { id: other } = await done(
        post('/projects', { name: 'another project' }, adminToken)
      );
      await stop(other, adminToken);
      expect((await read(id)).pending_action).not.toBeNull();

      await release(await stop());
      expect(await read(id)).toMatchObject({
        pending_action: null,
        open_action: 1,
      });
      expect(await listedAs(subject)).toEqual({
        pending: false,
        person: false,
      });
    });

    test('nothing past the deadline, and then a person until they answer', async () => {
      const { id, subject } = await lowStore({ lead_time: 1 });
      await sendAsHost({ id });
      const late = await pollFor({
        read: () => {
          return read(id);
        },
        pick: (each) => {
          return each.pending_action === null ? each : undefined;
        },
      });
      expect(late).toMatchObject({ state: 'ordered', needs_person: null });
      expect((await listedAs(subject)).pending).toBe(false);

      const { record } = await sendAsHost({ id });
      const called = {
        reason: 'delivery_overdue',
        since: record.record.evaluated_at,
      };
      expect((await read(id)).needs_person).toEqual(called);
      const again = (await sendAsHost({ id })).record.record;
      expect(again.decision.status).toBe('WAIT');
      expect((await read(id)).needs_person).toEqual(called);
      expect(await listedAs(subject)).toEqual({ pending: false, person: true });

      for (const stuck of ['1', 'NULL']) {
        await behindTheApplication(
          `UPDATE supervisions SET stuck_generation = ${stuck}
            WHERE public_id = :id`,
          id
        );
        expect((await read(id)).needs_person).toEqual(called);
      }

      await settle(id, 3);
      expect((await read(id)).needs_person).toBeNull();
    });

    test('a person while a stop holds it', async () => {
      const { id, subject } = await lowStore();
      const stopId = await stop();
      const { record } = await sendAsHost({ id });
      expect((await listedAs(subject)).person).toBe(true);
      expect(await read(id)).toMatchObject({
        pending_action: null,
        needs_person: { reason: 'stopped', since: record.record.evaluated_at },
      });

      await release(stopId);
      await sendAsHost({ id });
      expect(await read(id)).toMatchObject({
        pending_action: { generation: 2 },
        needs_person: null,
      });
    });

    test('400 for a filter that is neither true nor false', async () => {
      const answer = await get('/supervisions', { needs_person: 'maybe' });
      expect(codeOf(answer)).toEqual({
        status: 400,
        code: 'VALIDATION_FAILED',
      });
    });
  });

  describe('a preview', () => {
    const preview = (id: string, event: object, token = ana.token) => {
      return post(`/supervisions/${id}/preview`, { event }, token);
    };
    const settled = { type: 'settle', input: CANCELLED };

    const overdue = async () => {
      const { id } = await lowStore({ lead_time: 1 });
      await sendAsHost({ id });
      await pollFor({
        read: async () => {
          return (await sendAsHost({ id })).record.record.decision.status;
        },
        pick: (status) => {
          return status === 'REVIEW' || undefined;
        },
      });
      return id;
    };

    test('decides as the event will, and changes nothing', async () => {
      const id = await overdue();
      const before = await read(id);

      const { body, status } = await preview(id, settled);

      expect(status).toBe(200);
      expect(await read(id)).toEqual(before);
      const { record } = await settle(id, before.generation);
      const { action_commitment: _none, ...decision } = record.record.decision;
      expect(body.decision).toEqual({
        ...decision,
        wake_at: expect.any(String),
      });
      expect(body.action).toBeNull();
      expect({ ...body.memory, entered_at: null }).toEqual({
        ...record.memory,
        entered_at: null,
      });
    });

    test('names the readings and never says their value', async () => {
      const id = await overdue();
      const { body } = await preview(id, settled);

      expect(body.inputs[0].candidates).toEqual([
        { observation_id: expect.stringMatching(/^obs_/), withdrawn_by: null },
      ]);
      const [{ observation_id: withdraws }] = body.inputs[0].candidates;
      expect(body.inputs[0]).toMatchObject({
        name: 'level',
        status: 'ok',
        chosen: [withdraws],
        deadline: expect.any(String),
      });
      expect(JSON.stringify(body.inputs)).not.toContain('"qty"');

      const { subject } = await read(id);
      const observed_at = new Date().toISOString();
      const withdrawal = await done(
        post(
          '/observations',
          {
            project_id: projectId,
            subject,
            name: 'stock.level',
            withdraws,
            observed_at,
          },
          meterKey
        )
      );
      expect((await preview(id, settled)).body.inputs[0]).toMatchObject({
        chosen: [],
        candidates: [
          { observation_id: withdraws, withdrawn_by: withdrawal.id },
        ],
      });
    });

    test('says a stop would hold it, which calls nobody', async () => {
      seq += 1;
      const user = ({ id }: { id: string }) => {
        return [{ type: 'user', id }];
      };
      const { id } = await done(
        post('/supervisions', {
          project_id: projectId,
          kind: { key: 'four-eyes', version: 1 },
          config: {
            subject: `repo:${seq}`,
            n: 1,
            ttl: 3600,
            confirm_within: 600,
            roles: {
              proposer: user(ops),
              approver: user(ana),
              executor: [{ type: 'service', id: 'deployer' }],
              meter: [{ type: 'service', id: 'meter' }],
              provisioner: user(ops),
            },
          },
        })
      );
      const event = { id: 'p', type: 'propose', input: { change: 'a' } };
      const sent = { event, expected_generation: 0 };
      await done(post(`/supervisions/${id}/events`, sent));
      const approve = { type: 'approve', input: { proposal: 1 } };
      const statusOf = async () => {
        return (await preview(id, approve)).body.decision.status;
      };
      expect(await statusOf()).toBe('ACT');

      const stopId = await stop();
      expect(await statusOf()).toBe('HELD');
      const approval = {
        event: { id: 'a', ...approve },
        expected_generation: 1,
      };
      const { record } = await done(
        post(`/supervisions/${id}/events`, approval, ana.token)
      );
      expect(record.record.decision.status).toBe('HELD');
      expect((await read(id)).needs_person).toBeNull();

      const find = db.ActionStop.findOne.bind(db.ActionStop);
      const reading = jest.spyOn(db.ActionStop, 'findOne');
      reading.mockImplementationOnce(async (options) => {
        await release(stopId);
        return find(options);
      });
      expect(await statusOf()).toBe('HELD');
      reading.mockRestore();
      expect(await statusOf()).toBe('ACT');
    });

    test('answers while an event is being decided', async () => {
      const id = await overdue();
      await db.sequelize.transaction(async (transaction) => {
        await db.Supervision.findOne({
          where: { publicId: id },
          lock: true,
          transaction,
        });
        expect((await preview(id, settled)).status).toBe(200);
      });
    });

    test('is refused where the event would be', async () => {
      const id = await overdue();
      const refused = async (event: object, token?: string) => {
        return codeOf(await preview(id, event, token));
      };
      const forbidden = { status: 403, code: 'SUPERVISION_ROLE_FORBIDDEN' };
      expect(await refused(settled, ops.token)).toEqual(forbidden);
      expect(await refused({ type: 'tick' })).toEqual(forbidden);
      expect(await refused({ type: 'settle', input: {} })).toEqual({
        status: 400,
        code: 'VALIDATION_FAILED',
      });
      const close = { type: 'close' };
      expect(await refused(close, ops.token)).toEqual({
        status: 409,
        code: 'SUPERVISION_INTERVENTION_OPEN',
      });

      await settle(id, (await read(id)).generation);
      const { generation } = await read(id);
      const event = { id: 'end', ...close };
      const sent = { event, expected_generation: generation };
      await done(post(`/supervisions/${id}/events`, sent));
      expect(await refused(settled)).toEqual({
        status: 409,
        code: 'SUPERVISION_CLOSED',
      });
    });
  });

  test('a stop ends an action decided before the clock went back', async () => {
    const { id, subject } = await lowStore();
    await sendAsHost({ id });
    const later = (at: string) => {
      return `to_char(${at} AT TIME ZONE 'UTC' + interval '1 hour',
                        'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
    };
    await behindTheApplication(
      `UPDATE supervisions
            SET last_evaluated_at = last_evaluated_at + interval '1 hour',
                action_until = action_until + interval '1 hour',
                memory = jsonb_set(memory::jsonb, '{entered_at}', to_jsonb(
                  ${later("(memory->>'entered_at')::timestamptz")}))
          WHERE public_id = :id`,
      id
    );
    expect((await read(id)).pending_action).not.toBeNull();
    await release(await stop());
    expect((await read(id)).pending_action).toBeNull();
    expect((await listedAs(subject)).pending).toBe(false);
  });

  test('a preview is refused while the clock is before the last decision', async () => {
    const { id } = await lowStore();
    await sendAsHost({ id });
    await behindTheApplication(
      `UPDATE supervisions
          SET last_evaluated_at = last_evaluated_at + interval '1 hour'
        WHERE public_id = :id`,
      id
    );
    const event = { type: 'settle', input: CANCELLED };
    const sent = { event: { id: 'late', ...event }, expected_generation: 1 };
    const refused = codeOf(
      await post(`/supervisions/${id}/events`, sent, ana.token)
    );
    expect(refused.code).toBe('SUPERVISION_CLOCK_REGRESSED');
    expect(
      codeOf(await post(`/supervisions/${id}/preview`, { event }, ana.token))
    ).toEqual(refused);
  });

  test.each([
    ['/supervisions/none/preview', []],
    ['/supervisions/none/events', []],
    ['/projects/none/pause', ['a reason']],
  ])('400 for a list as the body of %s', async (route, body) => {
    expect(codeOf(await post(route, body))).toEqual({
      status: 400,
      code: 'VALIDATION_FAILED',
    });
  });

  test('an empty list is an empty body where no field is required', async () => {
    const { id } = await done(
      post('/projects', { name: 'a project to pause' }, adminToken)
    );
    expect(
      await done(post(`/projects/${id}/pause`, [], adminToken))
    ).toMatchObject({ id });
  });

  describe('the history', () => {
    /** Orders, waits twice and waits again: four records. */
    const lived = async () => {
      const { id } = await lowStore();
      for (let turn = 0; turn < 4; turn += 1) await sendAsHost({ id });
      return id;
    };
    const exported = async (id: string, query: object = {}) => {
      const { status, text, headers } = await get(
        `/supervisions/${id}/export`,
        query
      );
      expect(status).toBe(200);
      expect(headers['content-type']).toContain('application/x-ndjson');
      expect(headers['content-disposition']).toContain(`${id}.ndjson`);
      return text.trimEnd().split('\n');
    };
    const generationsOf = (data: { generation: number }[]) => {
      return data.map(({ generation }) => {
        return generation;
      });
    };

    test('is listed in order, from any generation on', async () => {
      const id = await lived();
      const route = `/supervisions/${id}/records`;
      const first = await done(get(route, { limit: 3 }));
      expect(generationsOf(first.data)).toEqual([1, 2, 3]);
      const rest = { limit: 3, cursor: first.next_cursor };
      expect(generationsOf((await done(get(route, rest))).data)).toEqual([4]);
      const { data, next_cursor } = await done(get(route, { after: 2 }));
      expect(generationsOf(data)).toEqual([3, 4]);
      expect(next_cursor).toBeNull();
      expect(first.data[0]).toMatchObject({
        event: { id: null },
        action: { order_up_to: 20 },
        record: { supervision_id: id },
      });
      for (const after of ['-1', '1.5', 'x', '2147483648']) {
        expect(codeOf(await get(route, { after }))).toEqual({
          status: 400,
          code: 'VALIDATION_FAILED',
        });
      }
    });

    test('is verified here, and outside from the export alone', async () => {
      const id = await lived();
      const { generation, head } = await read(id);
      expect(await done(get(`/supervisions/${id}/audit`))).toEqual({
        verified: true,
        diverged: null,
        unverifiable: [],
        generation,
        head,
      });
      expect(await auditOutside(await exported(id))).toBe(
        'verified: 4 generations'
      );
    });

    test('is exported from where the last export ended', async () => {
      const id = await lived();
      const [, ...kept] = await exported(id);
      await sendAsHost({ id });
      const [header, ...added] = await exported(id, { after: 4 });

      expect(added).toHaveLength(1);
      expect(await auditOutside([header, ...kept, ...added])).toBe(
        'verified: 5 generations'
      );
    });

    test('says where it was altered behind the application', async () => {
      const id = await lived();
      await behindTheApplication(
        `UPDATE supervision_records SET action = '{"qty":900}'
          WHERE generation = 1 AND supervision_id =
            (SELECT id FROM supervisions WHERE public_id = :id)`,
        id
      );
      const { generation, head } = await read(id);
      expect(await done(get(`/supervisions/${id}/audit`))).toEqual({
        verified: false,
        diverged: { at: 1, reason: 'input' },
        unverifiable: [],
        generation,
        head,
      });
    });

    test('says so where the rules of today refuse its kind', async () => {
      const id = await lived();
      const restock = conformanceKind('restock');
      const tick = { class: 'clock', input: { type: 'object' } };
      const events = { ...(restock.events as JsonObject), tick };
      const content = { ...restock, events };
      const project = await db.Project.findOne({
        where: { publicId: projectId },
      });
      const { id: kindId } = await db.SupervisionKindVersion.create({
        projectId: project!.id,
        key: 'restock',
        version: 99,
        content,
        digest: digest(content),
        createdAt: new Date(),
      });
      await behindTheApplication(
        `UPDATE supervisions SET kind_version_id = ${kindId}
           WHERE public_id = :id`,
        id
      );
      expect(await done(get(`/supervisions/${id}/audit`))).toMatchObject({
        verified: false,
        diverged: { at: 1, reason: 'kind' },
        unverifiable: [],
      });
    });

    test('says so where no record can follow from its config', async () => {
      const id = await lived();
      await behindTheApplication(
        `UPDATE supervisions SET config = '{}' WHERE public_id = :id`,
        id
      );
      expect(await done(get(`/supervisions/${id}/audit`))).toMatchObject({
        verified: false,
        diverged: { at: 1, reason: 'chain' },
      });
    });

    test.each([
      [`creator = jsonb_set(creator::jsonb, '{identity}', '"another"')`],
      [`creator = '{}'`],
      [`creator = NULL`],
      [`creator = '{"identity":"\\ud800"}'`],
      [`creator_salt = 'x'`],
      [`creator_salt = NULL`],
      [`config = '{"subject":"\\ud800"}'`],
    ])('says that its opening was changed: %s', async (change) => {
      const id = await lived();
      await behindTheApplication(
        `UPDATE supervisions SET ${change} WHERE public_id = :id`,
        id
      );
      expect(await done(get(`/supervisions/${id}/audit`))).toMatchObject({
        verified: false,
        diverged: { at: 1, reason: 'chain' },
      });
    });

    test('never calls a failure of its own an altered history', async () => {
      const id = await lived();
      const reads = jest.spyOn(db.Observation, 'findAll');
      reads.mockRejectedValueOnce(new RangeError('not of the data'));
      const { status } = await get(`/supervisions/${id}/audit`);
      reads.mockRestore();
      expect(status).toBe(500);
    });

    test.each([
      ['', '{"evaluated_at":"2026-01-01T00:00:00.000Z"}'],
      ['inputs', '['.repeat(5000) + ']'.repeat(5000)],
      ['inputs,0,candidates,0', 'null'],
      ['inputs,0,candidates,0,observation_id', '5'],
      ['inputs,0,candidates,0,withdrawn_by', '"obs_x"'],
      ['inputs,0,candidates,0,withdrawn_by', '{"observation_id":["a"]}'],
    ])('says which record is none: %s %.30s', async (at, value) => {
      const id = await lived();
      const whole = `jsonb_set(record::jsonb, '{${at}}', '${value}')`;
      await behindTheApplication(
        `UPDATE supervision_records SET record = ${at ? whole : `'${value}'`}
          WHERE generation = 2 AND supervision_id =
            (SELECT id FROM supervisions WHERE public_id = :id)`,
        id
      );
      expect(await done(get(`/supervisions/${id}/audit`))).toMatchObject({
        diverged: { at: 2, reason: 'record' },
      });
      expect(await auditOutside(await exported(id))).toContain('2: record');
    });

    test('shows the withdrawal that a decision was made without', async () => {
      const { id, subject } = await lowStore();
      const [reading] = (
        await done(get('/observations', { subject }, adminToken))
      ).data;
      await done(
        post(
          '/observations',
          {
            project_id: projectId,
            subject,
            name: 'stock.level',
            withdraws: reading.id,
            observed_at: new Date().toISOString(),
          },
          meterKey
        )
      );
      const { record } = await sendAsHost({ id });
      const [candidate] = record.record.inputs[0].candidates;
      const { withdrawn_by } = candidate;
      expect(candidate).toMatchObject({ redacted: false, stream_seq: 1 });
      expect(withdrawn_by).toEqual({
        observation_id: expect.stringMatching(/^obs_/),
        stream_seq: 2,
        commitment: expect.stringMatching(/^sha256s:/),
        observer: {
          kind: 'service',
          commitment: expect.stringMatching(/^sha256s:/),
        },
      });

      expect(await done(get(`/supervisions/${id}/audit`))).toMatchObject({
        verified: true,
      });
      const lines = await exported(id);
      expect(JSON.parse(lines[1]).observations).toHaveLength(2);
      expect(await auditOutside(lines)).toBe('verified: 1 generations');
      await behindTheApplication(
        `UPDATE observations SET stream_seq = 3
          WHERE public_id = '${withdrawn_by?.observation_id}' AND :id <> ''`,
        id
      );
      expect(await done(get(`/supervisions/${id}/audit`))).toMatchObject({
        diverged: { at: 1, reason: 'input' },
      });
    });

    test.each(Object.entries(FOLDED))(
      'says that its %s is not what the records add up to',
      async (column, value) => {
        const id = await lived();
        const { head } = await read(id);
        await behindTheApplication(
          `UPDATE supervisions SET ${column} = ${value} WHERE public_id = :id`,
          id
        );
        const generation = column === 'generation' ? 5 : 4;
        expect(await done(get(`/supervisions/${id}/audit`))).toEqual({
          verified: false,
          diverged: { at: generation, reason: 'supervision' },
          unverifiable: [],
          generation,
          head,
        });
      }
    );

    test.each([
      `'null'`,
      `jsonb_set(memory::jsonb, '{entered_at}', '"no time"')`,
    ])('judges a supervision too altered to be shown: %s', async (memory) => {
      const id = await lived();
      await release(await stop());
      const kept = await exported(id);
      await behindTheApplication(
        `UPDATE supervisions SET memory = ${memory} WHERE public_id = :id`,
        id
      );
      expect(await done(get(`/supervisions/${id}/audit`))).toMatchObject({
        verified: false,
        diverged: { at: 4, reason: 'supervision' },
      });
      expect(await exported(id)).toEqual(kept);
    });

    test('compares every column that a record may change', async () => {
      const columns = await db.sequelize
        .getQueryInterface()
        .describeTable('supervisions');
      expect(Object.keys(columns).sort()).toEqual(
        [...NOT_FOLDED, ...Object.keys(FOLDED)].sort()
      );
    });

    test('is verified after each thing a supervision lives through', async () => {
      const { id, subject } = await lowStore({ lead_time: 1 });
      const statuses: string[] = [];
      const holds = async ({ record }: Answered) => {
        statuses.push(record.record.decision.status);
        expect(await done(get(`/supervisions/${id}/audit`))).toMatchObject({
          verified: true,
          generation: statuses.length,
        });
      };
      const stopId = await stop();
      await holds(await sendAsHost({ id }));
      await release(stopId);
      await holds(await sendAsHost({ id }));
      await pollFor({
        read: () => {
          return read(id);
        },
        pick: ({ next_wake_at }) => {
          return Date.parse(next_wake_at) <= Date.now() || undefined;
        },
      });
      await holds(await sendAsHost({ id }));
      await holds(await settle(id, 3));
      await measure(subject, 'not a count');
      await holds(await sendAsHost({ id }));
      const event = { id: 'end', type: 'close' };
      const sent = { event, expected_generation: 5 };
      await holds(await done(post(`/supervisions/${id}/events`, sent)));
      expect(statuses).toEqual([
        'HELD',
        'ACT',
        'REVIEW',
        'OK',
        'CONTROL_INVALID',
        'CLOSED',
      ]);
      expect(await read(id)).toMatchObject({ closed_at: expect.any(String) });
    });

    test('names what it cannot redo for want of a reading', async () => {
      const id = await lived();
      await behindTheApplication(
        `DELETE FROM observations WHERE stream_id IN
           (SELECT id FROM observation_streams WHERE subject =
             (SELECT subject FROM supervisions WHERE public_id = :id))`,
        id
      );
      expect(await done(get(`/supervisions/${id}/audit`))).toMatchObject({
        verified: false,
        diverged: null,
        unverifiable: [1, 2, 3, 4],
      });
    });

    test('is whole however long, and ends at the head it started from', async () => {
      const { id } = await lowStore();
      for (let turn = 0; turn < 101; turn += 1) await sendAsHost({ id });
      expect(await done(get(`/supervisions/${id}/audit`))).toMatchObject({
        verified: true,
        generation: 101,
      });
      const lines = exportSupervision({
        supervision: await loadSupervision(id),
      });
      await sendAsHost({ id });
      const kept: string[] = [];
      for await (const line of lines) kept.push(line.trimEnd());
      expect(await auditOutside(kept)).toBe('verified: 101 generations');
    });

    const erase = async (id: string) => {
      for (const table of ['supervision_records', 'supervisions']) {
        const own = table === 'supervisions' ? 'id' : 'supervision_id';
        await behindTheApplication(
          `DELETE FROM ${table} WHERE ${own} =
             (SELECT id FROM supervisions WHERE public_id = :id)`,
          id
        );
      }
    };

    test('fails where its project is deleted once its records are read', async () => {
      const { id } = await lowStore();
      const supervision = await loadSupervision(id);
      const count = db.Supervision.count.bind(db.Supervision);
      const counting = jest.spyOn(db.Supervision, 'count');
      counting.mockImplementationOnce(async () => {
        const remains = await count({ where: { publicId: id } });
        await erase(id);
        return remains;
      });
      await expect(auditSupervision({ supervision })).rejects.toMatchObject({
        code: 'RESOURCE_NOT_FOUND',
      });
      counting.mockRestore();
    });

    test('fails where its project is deleted meanwhile', async () => {
      const id = await lived();
      const supervision = await loadSupervision(id);
      const find = db.Observation.findAll.bind(db.Observation);
      const reading = jest.spyOn(db.Observation, 'findAll');
      reading.mockImplementationOnce(async (options) => {
        await erase(id);
        return find(options);
      });

      const gone = { code: 'RESOURCE_NOT_FOUND' };
      await expect(auditSupervision({ supervision })).rejects.toMatchObject(
        gone
      );
      reading.mockRestore();
      const lines = exportSupervision({ supervision });
      await lines.next();
      await expect(lines.next()).rejects.toMatchObject(gone);
      const principal: Sender = {
        type: 'user',
        id: ana.id,
        kind: 'human',
        identity: `user:${ana.id}`,
        acts_for: null,
      };
      const event = { id: null, type: 'settle', input: CANCELLED, principal };
      await expect(
        previewEvent({ supervision, event: { ...event, cause: null } })
      ).rejects.toMatchObject(gone);
    });

    test('diverges for the reasons the specification lists', async () => {
      const spec = load(await fs.readFile(SPEC, 'utf-8'));
      expect(spec).toHaveProperty(
        'components.schemas.SupervisionAudit.properties.diverged.properties.reason.enum',
        Object.keys(DIVERGENCES)
      );
    });

    test('of a new one is empty, and holds', async () => {
      const { id } = await lowStore();
      expect(await exported(id)).toHaveLength(1);
      expect(await done(get(`/supervisions/${id}/audit`))).toMatchObject({
        verified: true,
        generation: 0,
      });
    });
  });

  test('each route takes its own permission', async () => {
    const { id } = await lowStore();
    const event = { type: 'settle', input: CANCELLED };
    const answers = (token: string) => {
      return Promise.all([
        post(`/supervisions/${id}/preview`, { event }, token),
        ...['records', 'audit', 'export'].map((name) => {
          return get(`/supervisions/${id}/${name}`, {}, token);
        }),
      ]);
    };
    const own = [
      'PreviewSupervisionEvent',
      'ListSupervisionRecords',
      'AuditSupervision',
      'ExportSupervision',
    ];
    for (const [at, action] of own.entries()) {
      const { token } = await person(`supreadsonly${at}`, [
        `supervisions:${action}`,
      ]);
      const refused = (await answers(token)).map(({ body }) => {
        return body.error?.code === 'FORBIDDEN';
      });
      expect({ action, refused }).toEqual({
        action,
        refused: own.map((each) => {
          return each !== action;
        }),
      });
    }
    for (const { status } of await answers(noPermToken)) {
      expect(status).toBe(404);
    }
    for (const { status } of await answers('no-credential')) {
      expect(status).toBe(401);
    }
  });
});
