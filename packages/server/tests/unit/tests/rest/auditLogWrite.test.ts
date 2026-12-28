import { randomUUID } from 'node:crypto';

import type { AuditEntry, AuditSink } from '@ttoss/audit';
import { makeAuditEntry, runAuditSinkConformance } from '@ttoss/audit/testing';
import { db } from 'src/db';
import { writeAssertedAuditEntries } from 'src/lib/auditEntryWrites';

import { setupProjectWithUsers } from '../../fixtures/bootstrap';
import { authenticatedTestClient, testClient } from '../../testClient';

const SOURCE = { type: 'service', name: 'audit-write-tests' } as const;

let userToken: string;
let userId: string;
let noPermToken: string;
let projectId: string;

beforeAll(async () => {
  const setup = await setupProjectWithUsers({
    prefix: 'auditwrite',
    policyActions: [
      'audit:WriteAuditEntries',
      'audit:GetAuditEntry',
      'audit:ListAuditEntries',
    ],
    createNoPermUser: true,
  });
  userToken = setup.userToken;
  userId = setup.userId;
  noPermToken = setup.noPermToken!;
  projectId = setup.projectId;
});

const toWire = (
  entry: AuditEntry,
  source: { type: string; name: string } = SOURCE
) => {
  return {
    id: entry.id,
    occurred_at: entry.occurredAt.toISOString(),
    action: entry.action,
    outcome: entry.outcome,
    actor: entry.actor,
    resource: entry.resource,
    request_id: entry.requestId,
    ip: entry.ip,
    user_agent: entry.userAgent,
    detail: entry.metadata,
    intent_id: entry.intentId,
    source,
  };
};

const postEntries = (args: { token: string; entries: unknown[] }) => {
  return authenticatedTestClient(args.token)
    .post('/api/v1/audit-log')
    .send({ project_id: projectId, entries: args.entries });
};

/** A service's sink writing through the route. */
const routeSink = (): AuditSink => {
  return {
    write: async ({ entries }) => {
      const res = await postEntries({
        token: userToken,
        entries: entries.map((entry) => {
          return toWire(entry);
        }),
      });
      if (res.status !== 201) {
        throw new Error(`audit write answered ${res.status}`);
      }
    },
  };
};

/** The entry as `audit_entries` holds it: the asserted actor is `acts_for`. */
const storedEntry = (
  row: InstanceType<(typeof db)['AuditEntry']>
): AuditEntry => {
  return {
    id: row.publicId,
    occurredAt: row.createdAt,
    action: row.action,
    outcome: row.outcome as AuditEntry['outcome'],
    actor:
      row.actsForType && row.actsForId
        ? { type: row.actsForType, id: row.actsForId }
        : null,
    resource:
      row.resourceType && row.resourcePublicId
        ? { type: row.resourceType, id: row.resourcePublicId }
        : null,
    requestId: row.requestId,
    ip: row.ip,
    userAgent: row.userAgent,
    metadata: row.detail,
    intentId: row.intentId,
  };
};

const LONG = 'x'.repeat(256);

runAuditSinkConformance({
  name: 'POST /api/v1/audit-log',
  setup: async () => {
    return {
      sink: routeSink(),
      unavailableSink: {
        write: async () => {
          await fetch('http://127.0.0.1:1/api/v1/audit-log', {
            method: 'POST',
          });
        },
      },
      readEntries: async ({ ids }) => {
        const rows = await db.AuditEntry.findAll({
          where: { publicId: ids, sourceName: SOURCE.name },
        });
        return rows.map(storedEntry);
      },
    };
  },
});

describe('POST /api/v1/audit-log', () => {
  test('stores the batch, the writer as principal and the asserted actor as acts_for', async () => {
    const entry = makeAuditEntry({
      actor: { type: 'user', id: 'usr_asserted' },
      metadata: { changedFields: ['title'] },
    });

    const res = await postEntries({
      token: userToken,
      entries: [toWire(entry)],
    });

    expect(res.status).toBe(201);
    expect(res.body.data).toHaveLength(1);
    const read = await authenticatedTestClient(userToken).get(
      `/api/v1/audit-log/${entry.id}`
    );
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({
      id: entry.id,
      project_id: projectId,
      principal_type: 'user',
      principal_id: userId,
      acts_for: { type: 'user', id: 'usr_asserted' },
      action: entry.action,
      outcome: entry.outcome,
      resource_public_id: 'doc_1',
      status: null,
      source: SOURCE,
      detail: { changedFields: ['title'] },
      created_at: entry.occurredAt.toISOString(),
    });
  });

  test('list filters by source_name', async () => {
    // A name only this entry carries: the conformance suite fills SOURCE past one page.
    const source = { type: 'service', name: `audit-list-${randomUUID()}` };
    const entry = makeAuditEntry();
    await postEntries({ token: userToken, entries: [toWire(entry, source)] });

    const res = await authenticatedTestClient(userToken)
      .get('/api/v1/audit-log')
      .query({ project_id: projectId, source_name: source.name });

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([
      expect.objectContaining({ id: entry.id, source }),
    ]);
  });

  test('401 without a credential', async () => {
    const res = await testClient
      .post('/api/v1/audit-log')
      .send({ project_id: projectId, entries: [toWire(makeAuditEntry())] });

    expect(res.status).toBe(401);
  });

  test('403 without audit:WriteAuditEntries, and nothing is stored', async () => {
    const entry = makeAuditEntry();

    const res = await postEntries({
      token: noPermToken,
      entries: [toWire(entry)],
    });

    expect(res.status).toBe(403);
    expect(await db.AuditEntry.count({ where: { publicId: entry.id } })).toBe(
      0
    );
  });

  test('a batch with one invalid entry stores none', async () => {
    const valid = makeAuditEntry();
    const invalid = { ...toWire(makeAuditEntry()), outcome: 'maybe' };

    const res = await postEntries({
      token: userToken,
      entries: [toWire(valid), invalid],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(await db.AuditEntry.count({ where: { publicId: valid.id } })).toBe(
      0
    );
  });

  test.each([
    ['action', { action: LONG }],
    ['ip', { ip: LONG }],
    ['request_id', { request_id: LONG }],
    ['resource.id', { resource: { type: 'document', id: LONG } }],
  ])('400 for a longer %s than is stored', async (_, change) => {
    const res = await postEntries({
      token: userToken,
      entries: [{ ...toWire(makeAuditEntry()), ...change }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('a batch repeating a stored id is 409 AUDIT_ENTRY_EXISTS and stores none', async () => {
    const stored = makeAuditEntry();
    await postEntries({ token: userToken, entries: [toWire(stored)] });
    const sibling = makeAuditEntry();

    const res = await postEntries({
      token: userToken,
      entries: [
        toWire(sibling),
        toWire({ ...stored, action: 'documents.delete' }),
      ],
    });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('AUDIT_ENTRY_EXISTS');
    expect(await db.AuditEntry.count({ where: { publicId: sibling.id } })).toBe(
      0
    );
    const original = await db.AuditEntry.findOne({
      where: { publicId: stored.id },
    });
    expect(original?.action).toBe(stored.action);
  });

  test('a batch repeating one of its own ids is 400 and stores none', async () => {
    const entry = makeAuditEntry();

    const res = await postEntries({
      token: userToken,
      entries: [toWire(entry), toWire(entry)],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
    expect(await db.AuditEntry.count({ where: { publicId: entry.id } })).toBe(
      0
    );
  });

  test('detail carrying the reserved columns key is 400', async () => {
    const entry = makeAuditEntry({ metadata: { columns: { status: 200 } } });

    const res = await postEntries({
      token: userToken,
      entries: [toWire(entry)],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });

  test('a store that refuses the batch is 503 AUDIT_UNAVAILABLE and stores none', async () => {
    // Refuses only asserted rows, so the request's own audit intent still stores.
    await db.sequelize.query(`
      CREATE OR REPLACE FUNCTION audit_write_test_refuse() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'audit store unavailable'; END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER audit_write_test_refuse BEFORE INSERT ON audit_entries
        FOR EACH ROW WHEN (NEW.source_name IS NOT NULL)
        EXECUTE FUNCTION audit_write_test_refuse();`);
    const entry = makeAuditEntry();
    try {
      const res = await postEntries({
        token: userToken,
        entries: [toWire(entry)],
      });

      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('AUDIT_UNAVAILABLE');
    } finally {
      await db.sequelize.query(
        'DROP TRIGGER IF EXISTS audit_write_test_refuse ON audit_entries'
      );
    }
    expect(await db.AuditEntry.count({ where: { publicId: entry.id } })).toBe(
      0
    );
  });

  test.each(['project', 'organization'])(
    'the entries are answered though their %s was deleted since',
    async (owner) => {
      const { id, metadata: _none, ...entry } = makeAuditEntry();
      const gone = { id: 2 ** 31 - 1, publicId: 'gone' };
      const answered = await writeAssertedAuditEntries({
        scope: owner === 'project' ? { project: gone } : { organization: gone },
        writer: {
          principalType: 'user',
          principalId: userId,
          onBehalfOf: null,
        },
        entries: [{ ...entry, id, metadata: null, source: SOURCE }],
      });

      expect(answered).toMatchObject([{ id }]);
    }
  );

  test('an entry without source is 400', async () => {
    const { source: _source, ...entry } = toWire(makeAuditEntry());

    const res = await postEntries({ token: userToken, entries: [entry] });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_FAILED');
  });
});
