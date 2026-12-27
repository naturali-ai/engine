import {
  audit,
  type AuditEntry,
  type AuditHeader,
  type AuditVerdict,
  commit,
  commitPrincipal,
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

/** Who opened it, as its genesis commits to them. */
const creatorOf = ({ creator, creatorSalt }: SupervisionRow) => {
  if (!creator || !creatorSalt) return null;
  const principal = creator as Sender;
  const salt = Buffer.from(creatorSalt, 'hex');
  const commitment = commitPrincipal({ principal, salt });
  return {
    creator: { kind: principal.kind, commitment },
    content: { creator: principal },
    salts: { creator: creatorSalt },
  };
};

/** In the format of its evaluator: one that names no creator says so. */
const headerOf = (supervision: SupervisionRow) => {
  const kind = supervision.kind.content as Kind;
  return {
    format: kind.evaluator.replace('control/', 'supervision/'),
    supervision_id: supervision.publicId,
    created_at: supervision.createdAt.toISOString(),
    kind,
    config: supervision.config as JsonObject,
    config_salt: supervision.configSalt,
    ...creatorOf(supervision),
    head: supervision.head,
  };
};

const namedBy = (row: RecordRow): string[] => {
  const { inputs } = row.record as SupervisionRecord;
  return inputs.flatMap(({ candidates }) => {
    return candidates.flatMap(({ observation_id, withdrawn_by }) => {
      return withdrawn_by
        ? [observation_id, withdrawn_by.observation_id]
        : [observation_id];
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

const isSalt = (hex: string): boolean => {
  const salt = Buffer.from(hex, 'hex');
  return salt.length === SALT_BYTES && salt.toString('hex') === hex;
};

/** The core refuses to audit from a kind or a config it cannot open. */
const hasItsHeader = (supervision: SupervisionRow): boolean => {
  const { kind, config, configSalt, configDigest, creatorSalt } = supervision;
  const salt = Buffer.from(configSalt, 'hex');
  return (
    [configSalt, creatorSalt ?? configSalt].every(isSalt) &&
    digest(kind.content as JsonValue) === kind.digest &&
    commit({ value: config as JsonValue, salt }) === configDigest
  );
};

/** The header, if the rules of this version admit what it holds. */
const admittedHeader = (supervision: SupervisionRow): AuditHeader | null => {
  const { kind } = validateKind(supervision.kind.content as JsonValue);
  const opener = creatorOf(supervision);
  if (!kind || !opener) return null;
  const config = supervision.config as JsonValue;
  if (validateConfig({ kind, config }).memory === null) return null;
  return { ...headerOf(supervision), ...opener, format: 'supervision/3' };
};

/** What the row began with, which it keeps unless a record changes it. */
const givenOf = (
  supervision: SupervisionRow,
  { creator }: AuditHeader
): JsonObject => {
  const kind = supervision.kind.content as Kind;
  const config = supervision.config as JsonObject;
  const { supervision: opened } = openSupervision({
    supervision_id: supervision.publicId,
    kind,
    config,
    config_salt: Buffer.from(supervision.configSalt, 'hex'),
    creator,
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
const isItsRecords = async (
  supervision: SupervisionRow,
  header: AuditHeader
): Promise<boolean> => {
  const [rows] = await db.sequelize.query(
    `SELECT supervisions_holds(it, :given) AS holds
       FROM supervisions it WHERE id = :id`,
    {
      replacements: {
        id: supervision.id,
        given: JSON.stringify(givenOf(supervision, header)),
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
   * `kind`: these rules cannot audit it, whether or not it was changed.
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

const auditFrom = async (
  header: AuditHeader,
  entries: AsyncIterable<AuditEntry>
): Promise<AuditVerdict> => {
  try {
    return await audit({ header, entries });
  } catch (error) {
    // The rest of the header was checked, so its creator is nobody.
    if (!(error instanceof RangeError)) throw error;
    const diverged = { at: 0, reason: 'input' } as const;
    return { verified: false, diverged, unverifiable: [] };
  }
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
  const header = isKept ? admittedHeader(supervision) : null;
  if (!header) {
    const diverged = { at: 1, reason: isKept ? 'kind' : 'chain' } as const;
    return { verified: false, diverged, unverifiable: [], generation, head };
  }
  const verdict = await auditFrom(
    header,
    readEntries({ supervision, after: 0 })
  );
  if (verdict.diverged || (await isItsRecords(supervision, header))) {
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
