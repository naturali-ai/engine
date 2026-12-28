import { randomUUID } from 'node:crypto';

import type { AuditEntry } from '@ttoss/audit';
import { makeAuditEntry, runAuditSinkConformance } from '@ttoss/audit/testing';
import { db } from 'src/db';
import {
  AUDIT_COLUMNS_KEY,
  createAuditEntrySink,
  insertAuditEntries,
} from 'src/lib/auditSink';

/** An entry as `audit_entries` holds it, read back without the sink. */
const toAuditEntry = (
  row: InstanceType<(typeof db)['AuditEntry']>
): AuditEntry => {
  return {
    id: row.publicId,
    occurredAt: row.createdAt,
    action: row.action,
    outcome: row.outcome as AuditEntry['outcome'],
    actor:
      row.principalType && row.principalId
        ? { type: row.principalType, id: row.principalId }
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

runAuditSinkConformance({
  name: 'audit_entries',
  setup: async () => {
    return {
      sink: createAuditEntrySink({ insert: insertAuditEntries }),
      unavailableSink: createAuditEntrySink({
        insert: ({ rows, transaction }) => {
          return db.AuditEntry.schema('audit_store_unreachable').bulkCreate(
            rows,
            { returning: true, transaction }
          );
        },
      }),
      readEntries: async ({ ids }) => {
        const rows = await db.AuditEntry.findAll({
          where: { publicId: ids },
        });
        return rows.map(toAuditEntry);
      },
    };
  },
});

describe('audit_entries columns', () => {
  const stored = async (columns: object) => {
    const id = `audit_${randomUUID()}`;
    const entry = makeAuditEntry({
      id,
      metadata: { [AUDIT_COLUMNS_KEY]: columns },
    });
    const beside = makeAuditEntry({ id: `audit_${randomUUID()}` });
    const sink = createAuditEntrySink({ insert: insertAuditEntries });
    await sink.write({ entries: [entry, beside] });
    expect(await db.AuditEntry.count({ where: { publicId: beside.id } })).toBe(
      1
    );
    return db.AuditEntry.findOne({ where: { publicId: id } });
  };

  test.each(['projectId', 'organizationId'])(
    'one whose %s was deleted since is stored without it',
    async (column) => {
      expect(await stored({ [column]: 2 ** 31 - 1 })).toMatchObject({
        [column]: null,
      });
    }
  );

  test('a name longer than its column is none, and not that of another', async () => {
    const resourceSrn = `srn:project/proj_x/ledger/${'x'.repeat(255)}`;
    expect(await stored({ resourceSrn })).toMatchObject({ resourceSrn: null });
  });

  test('the columns key fills the columns and stays out of detail', async () => {
    const sink = createAuditEntrySink({ insert: insertAuditEntries });
    await sink.write({
      entries: [
        {
          id: 'audit_columnskeyrow1',
          occurredAt: new Date(),
          action: 'secrets:DeleteSecret',
          outcome: 'success',
          actor: { type: 'user', id: 'user_columns' },
          resource: { type: 'secret', id: 'sec_columns' },
          requestId: null,
          ip: null,
          userAgent: null,
          intentId: 'audit_columnsintent1',
          metadata: {
            additionalChecks: [],
            [AUDIT_COLUMNS_KEY]: {
              projectId: null,
              projectPublicId: null,
              actsFor: { type: 'end_user', id: 'eu_1' },
              onBehalfOf: null,
              resourceSrn: 'srn:project/proj_x/secret/sec_columns',
              resourcePathSrn: null,
              resourcePublicId: null,
              status: 204,
            },
          },
        },
      ],
    });
    const row = await db.AuditEntry.findOne({
      where: { publicId: 'audit_columnskeyrow1' },
    });
    expect(row).toMatchObject({
      status: 204,
      actsForType: 'end_user',
      actsForId: 'eu_1',
      resourceSrn: 'srn:project/proj_x/secret/sec_columns',
      resourceType: 'secret',
      resourcePublicId: 'sec_columns',
      intentId: 'audit_columnsintent1',
      detail: { additionalChecks: [] },
    });
  });
});
