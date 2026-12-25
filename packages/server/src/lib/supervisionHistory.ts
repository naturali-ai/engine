import {
  audit,
  type AuditEntry,
  type AuditHeader,
  type AuditVerdict,
  commit,
  digest,
  type JsonObject,
  type JsonValue,
  type Kind,
  type Memory,
  openSupervision,
  type Sender,
  type SupervisionRecord,
  validateConfig,
  validateKind,
} from '@naturali/control';
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { observationsForAudit } from './observations';
import { type Page, paginatedList } from './pagination';
import { supervisionNotFound, type SupervisionRow } from './supervisions';

/**
 * The records of a supervision, read in the order of their generations. They
 * never change, so a reader that goes on from one misses none.
 */

const log = createDebug('naturali-engine:supervisions');

type RecordRow = InstanceType<(typeof db)['SupervisionRecord']>;

/** Each may name hundreds of observations, and all of a batch are in memory. */
const BATCH_SIZE = 10;

const SALT_BYTES = 16;

export const mapRecord = (row: RecordRow) => {
  return {
    generation: row.generation,
    event: {
      id: row.eventId,
      input: row.input as JsonValue,
      principal: row.principal as Sender,
    },
    action: row.action as JsonObject | null,
    memory: row.memory as Memory,
    record: row.record as SupervisionRecord,
  };
};

export const listRecords = async (args: {
  supervision: SupervisionRow;
  after?: number;
  limit?: number;
  cursor?: string;
}): Promise<Page<ReturnType<typeof mapRecord>>> => {
  const { supervision, after = 0, limit, cursor } = args;
  const { id: supervisionId, publicId } = supervision;
  log('listRecords: id=%s after=%d', publicId, after);
  return paginatedList({
    limit,
    cursor,
    model: db.SupervisionRecord,
    filters: { supervisionId, after },
    where: { supervisionId, generation: { [Op.gt]: after } },
    order: [['generation', 'ASC']],
    tiebreak: [],
    query: ({ where, limit: rows, order }) => {
      return db.SupervisionRecord.findAll({ where, order, limit: rows });
    },
    map: mapRecord,
  });
};

const headerOf = (supervision: SupervisionRow): AuditHeader => {
  return {
    format: 'supervision/1',
    supervision_id: supervision.publicId,
    created_at: supervision.createdAt.toISOString(),
    kind: supervision.kind.content as Kind,
    config: supervision.config as JsonObject,
    config_salt: supervision.configSalt,
    head: supervision.head,
  };
};

const namedBy = (row: RecordRow): string[] => {
  const { inputs } = row.record as SupervisionRecord;
  return inputs.flatMap(({ candidates }) => {
    return candidates.map(({ observation_id }) => {
      return observation_id;
    });
  });
};

const entriesOf = async (rows: RecordRow[]): Promise<AuditEntry[]> => {
  const ids = [...new Set(rows.flatMap(namedBy))];
  const stored = await observationsForAudit({ ids });
  return rows.map((row) => {
    const { event, action, memory, record } = mapRecord(row);
    const { id: event_id, input, principal } = event;
    return {
      record,
      content: { event_id, input, principal, action, memory },
      salts: row.salts,
      observations: [...new Set(namedBy(row))].flatMap((id) => {
        return stored.get(id) ?? [];
      }),
    };
  });
};

/**
 * Up to the head of the header: what is recorded meanwhile is of another. It
 * fails if the project was deleted on the way, which would read as altered.
 */
const readEntries = async function* (args: {
  supervision: SupervisionRow;
  after: number;
}): AsyncGenerator<AuditEntry> {
  const { id: supervisionId, publicId, generation: last } = args.supervision;
  for (let { after } = args; after < last;) {
    const rows = await db.SupervisionRecord.findAll({
      where: { supervisionId, generation: { [Op.gt]: after, [Op.lte]: last } },
      order: [['generation', 'ASC']],
      limit: BATCH_SIZE,
    });
    if (rows.length === 0) break;
    yield* await entriesOf(rows);
    after = rows[rows.length - 1].generation;
  }
  const remains = await db.Supervision.count({ where: { id: supervisionId } });
  if (remains === 0) throw supervisionNotFound(publicId);
};

/** The core refuses to audit from a kind or a config it cannot open. */
const hasItsHeader = (supervision: SupervisionRow): boolean => {
  const { kind, config, configSalt, configDigest } = supervision;
  const salt = Buffer.from(configSalt, 'hex');
  return (
    salt.length === SALT_BYTES &&
    salt.toString('hex') === configSalt &&
    digest(kind.content as JsonValue) === kind.digest &&
    commit({ value: config as JsonValue, salt }) === configDigest
  );
};

/** By the rules of this version, which may be stricter than those it began by. */
const isAdmitted = (supervision: SupervisionRow): boolean => {
  const { kind } = validateKind(supervision.kind.content as JsonValue);
  if (!kind) return false;
  const config = supervision.config as JsonValue;
  return validateConfig({ kind, config }).memory !== null;
};

/** What the row began with, which it keeps unless a record changes it. */
const givenOf = (supervision: SupervisionRow): JsonObject => {
  const kind = supervision.kind.content as Kind;
  const config = supervision.config as JsonObject;
  const { memory } = validateConfig({ kind, config });
  const opened = openSupervision({
    supervision_id: supervision.publicId,
    kind,
    kind_digest: supervision.kind.digest,
    config,
    config_salt: Buffer.from(supervision.configSalt, 'hex'),
    memory: memory!,
    created_at: supervision.createdAt.toISOString(),
  });
  return {
    kind_key: kind.key,
    subject: config.subject,
    head: opened.head,
    memory: opened.memory,
  };
};

/**
 * Whether the row, as it is now, is what its records add up to by the function
 * that writes it. One statement, so an event decided meanwhile is in both.
 */
const isItsRecords = async (supervision: SupervisionRow): Promise<boolean> => {
  const [rows] = await db.sequelize.query(
    `SELECT supervisions_holds(it, :given) AS holds
       FROM supervisions it WHERE id = :id`,
    {
      replacements: {
        id: supervision.id,
        given: JSON.stringify(givenOf(supervision)),
      },
    }
  );
  const [row] = rows as { holds: boolean }[];
  if (!row) throw supervisionNotFound(supervision.publicId);
  return row.holds;
};

type Diverged = {
  at: number;
  /**
   * `kind`: it cannot be audited by these rules, which says nothing of a change.
   * `supervision`: the records hold, and the row is not what they say.
   */
  reason:
    NonNullable<AuditVerdict['diverged']>['reason'] | 'kind' | 'supervision';
};

type SupervisionVerdict = Omit<AuditVerdict, 'diverged'> & {
  diverged: Diverged | null;
  generation: number;
  head: string;
};

/**
 * deferred: it redoes the whole history in the request, some hundred records a
 * second; past what a client waits for, an export is audited outside.
 */
export const auditSupervision = async (args: {
  supervision: SupervisionRow;
}): Promise<SupervisionVerdict> => {
  const { supervision } = args;
  const { generation, head } = supervision;
  log('auditSupervision: id=%s', supervision.publicId);
  const isKept = hasItsHeader(supervision);
  if (!isKept || !isAdmitted(supervision)) {
    const diverged = { at: 1, reason: isKept ? 'kind' : 'chain' } as const;
    return { verified: false, diverged, unverifiable: [], generation, head };
  }
  const verdict = await audit({
    header: headerOf(supervision),
    entries: readEntries({ supervision, after: 0 }),
  });
  if (verdict.diverged || (await isItsRecords(supervision))) {
    return { ...verdict, generation, head };
  }
  const diverged = { at: generation, reason: 'supervision' } as const;
  return { ...verdict, verified: false, diverged, generation, head };
};

/** What `naturali-control-audit` reads: the header, then a record a line. */
export const exportSupervision = async function* (args: {
  supervision: SupervisionRow;
  after?: number;
}): AsyncGenerator<string> {
  const { supervision, after = 0 } = args;
  log('exportSupervision: id=%s after=%d', supervision.publicId, after);
  yield `${JSON.stringify(headerOf(supervision))}\n`;
  for await (const entry of readEntries({ supervision, after })) {
    yield `${JSON.stringify(entry)}\n`;
  }
};
