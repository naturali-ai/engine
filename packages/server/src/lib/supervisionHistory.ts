import {
  audit,
  type AuditEntry,
  type AuditHeader,
  type AuditVerdict,
  CanonicalJsonError,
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
import { servedPrincipal } from './principals';
import {
  loadSupervision,
  supervisionNotFound,
  type SupervisionRow,
} from './supervisions';

/**
 * The records of a supervision, read in the order of their generations. They
 * never change, so a reader that goes on from one misses none.
 */

const log = createDebug('naturali-engine:supervisions');

type RecordRow = InstanceType<(typeof db)['SupervisionRecord']>;

/** Each may name hundreds of observations, and all of a batch are in memory. */
const BATCH_SIZE = 10;

export const mapRecord = (row: RecordRow) => {
  return {
    generation: row.generation,
    event: {
      id: row.eventId,
      input: row.input as JsonValue,
      principal: row.principal as Sender,
    },
    action: row.action as JsonObject | null,
    memory: row.memory as Memory | null,
    record: row.record as SupervisionRecord,
    content_redacted_at: row.contentRedactedAt,
    ...servedPrincipal({
      row,
      prefix: 'contentRedactedBy',
      wire: 'content_redacted_by_',
    }),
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

/** The core refuses a value that it never wrote. */
const isAltered = (error: unknown): boolean => {
  return error instanceof RangeError || error instanceof CanonicalJsonError;
};

/** Empty for who no genesis commits to: an audit finds that it is not theirs. */
const committed = (args: Parameters<typeof commitPrincipal>[0]): string => {
  try {
    return commitPrincipal(args);
  } catch (error) {
    if (!isAltered(error)) throw error;
    return '';
  }
};

/** What the genesis commits to of who opened it, which outlives who it was. */
export const creatorCommitmentOf = (
  supervision: Pick<
    SupervisionRow,
    'creator' | 'creatorSalt' | 'creatorCommitment'
  >
): AuditHeader['creator'] | null => {
  const { creator, creatorSalt, creatorCommitment } = supervision;
  if (creatorCommitment) return creatorCommitment as AuditHeader['creator'];
  // expand-contract: 2026-12-28-supervision-content-erasable
  if (!creator || !creatorSalt) return null;
  const principal = creator as Sender;
  const salt = Buffer.from(creatorSalt, 'hex');
  return { kind: principal.kind, commitment: committed({ principal, salt }) };
};

/** Who opened it, as its genesis commits to them. */
const creatorOf = (supervision: SupervisionRow) => {
  const creator = creatorCommitmentOf(supervision);
  if (!creator) return null;
  if (supervision.contentRedactedAt) {
    return { creator, content: {}, salts: {} };
  }
  return {
    creator,
    content: { creator: supervision.creator as Sender },
    salts: { creator: supervision.creatorSalt ?? '' },
  };
};

/** In the format of its evaluator, whether or not these rules know it. */
const headerOf = (supervision: SupervisionRow) => {
  const kind = supervision.kind.content as JsonObject | null;
  const evaluator = String(kind?.evaluator ?? '');
  return {
    format: evaluator.replace('control/', 'supervision/'),
    supervision_id: supervision.publicId,
    created_at: supervision.createdAt.toISOString(),
    kind,
    ...(!supervision.contentRedactedAt && {
      config: supervision.config as JsonObject,
      config_salt: supervision.configSalt ?? undefined,
    }),
    config_commitment: supervision.configDigest,
    ...creatorOf(supervision),
    head: supervision.head,
  };
};

/**
 * The observations a record names, whatever its shape and depth: the core
 * judges one that was altered, and not a query that fails.
 */
const namedBy = (row: RecordRow): string[] => {
  const ids = new Set<string>();
  const open = [(row.record as JsonObject | null)?.inputs];
  for (const held of open) {
    if (!held || typeof held !== 'object') continue;
    for (const [key, value] of Object.entries(held)) {
      const isId = key === 'observation_id' && typeof value === 'string';
      if (!isId) open.push(value);
      else if (!value.includes('\0')) ids.add(value);
    }
  }
  return [...ids];
};

const entriesOf = async (rows: RecordRow[]): Promise<AuditEntry[]> => {
  const ids = [...new Set(rows.flatMap(namedBy))];
  const stored = await observationsForAudit({ ids });
  return rows.map((row) => {
    const { salts } = row;
    const entry = {
      record: row.record as SupervisionRecord,
      observations: namedBy(row).flatMap((id) => {
        return stored.get(id) ?? [];
      }),
    };
    if (!salts) return { ...entry, content: {}, salts: {} };
    const content = {
      event_id: row.eventId,
      input: row.input as JsonValue,
      principal: row.principal as Sender,
      action: row.action as JsonObject | null,
      memory: row.memory as Memory,
    };
    return { ...entry, content, salts };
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

type OpeningFault = 'chain' | 'kind';

/** Whether these rules open the config, once it is the one committed to. */
const configFault = (args: {
  supervision: SupervisionRow;
  kind: Kind;
}): OpeningFault | null => {
  const { configSalt, configDigest } = args.supervision;
  const config = args.supervision.config as JsonValue;
  const salt = Buffer.from(configSalt ?? '', 'hex');
  if (commit({ value: config, salt }) !== configDigest) return 'chain';
  return validateConfig({ kind: args.kind, config }).memory ? null : 'kind';
};

const headerIn = (supervision: SupervisionRow): AuditHeader | OpeningFault => {
  const { kind: version, contentRedactedAt } = supervision;
  const content = version.content as JsonValue;
  if (digest(content) !== version.digest) return 'chain';
  const { kind } = validateKind(content);
  if (!kind) return 'kind';
  const fault = contentRedactedAt ? null : configFault({ supervision, kind });
  if (fault) return fault;
  const opener = creatorOf(supervision);
  if (!opener?.creator.commitment) return 'chain';
  return { ...headerOf(supervision), ...opener, format: 'supervision/1' };
};

/**
 * Of an erased one, whose config is not there to open again: the first record,
 * which the audit found to follow from the header.
 */
const givenErased = async (
  supervision: SupervisionRow
): Promise<JsonObject> => {
  const { id: supervisionId, kind, head } = supervision;
  const first = await db.SupervisionRecord.findOne({
    where: { supervisionId, generation: 1 },
  });
  const { key } = kind.content as Kind;
  const { prev } = (first?.record ?? { prev: head }) as { prev: string };
  return { kind_key: key, head: prev };
};

/** What the row began with, which it keeps unless a record changes it. */
const givenOf = async (
  supervision: SupervisionRow,
  { creator }: AuditHeader
): Promise<JsonObject> => {
  if (supervision.contentRedactedAt) return givenErased(supervision);
  const kind = supervision.kind.content as Kind;
  const config = supervision.config as JsonObject;
  const { supervision: opened } = openSupervision({
    supervision_id: supervision.publicId,
    kind,
    config,
    config_salt: Buffer.from(supervision.configSalt ?? '', 'hex'),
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
 * that writes it. One statement, so an event decided meanwhile is in both. One
 * erased meanwhile, which happens once, is asked again for what it is since.
 */
const isItsRecords = async (
  supervision: SupervisionRow,
  header: AuditHeader
): Promise<boolean> => {
  const [rows] = await db.sequelize.query(
    `SELECT supervisions_holds(it, :given) AS holds,
            content_redacted_at IS NOT NULL AS erased
       FROM supervisions it WHERE id = :id`,
    {
      replacements: {
        id: supervision.id,
        given: JSON.stringify(await givenOf(supervision, header)),
      },
    }
  );
  const [row] = rows as { holds: boolean; erased: boolean }[];
  if (!row) throw supervisionNotFound(supervision.publicId);
  if (row.erased && !supervision.contentRedactedAt) {
    return isItsRecords(await loadSupervision(supervision.publicId), header);
  }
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

/**
 * The header, or why there is none: `chain` if the row is not what was written,
 * `kind` if the rules of this version refuse it.
 */
const openingOf = async (
  supervision: SupervisionRow
): Promise<AuditHeader | OpeningFault> => {
  try {
    const header = headerIn(supervision);
    if (typeof header === 'string') return header;
    // With no entry it reads the header alone, and throws if it is none.
    const { diverged } = await audit({ header, entries: [] });
    return diverged?.reason === 'record' ? 'chain' : header;
  } catch (error) {
    if (!isAltered(error)) throw error;
    return 'chain';
  }
};

type Verdict = Omit<SupervisionVerdict, 'generation' | 'head'>;

const verdictOf = async (supervision: SupervisionRow): Promise<Verdict> => {
  const divergedAt = (at: number, reason: Diverged['reason']): Verdict => {
    return { verified: false, diverged: { at, reason }, unverifiable: [] };
  };
  const header = await openingOf(supervision);
  if (typeof header === 'string') return divergedAt(1, header);
  const entries = readEntries({ supervision, after: 0 });
  const verdict = await audit({ header, entries });
  if (verdict.diverged || (await isItsRecords(supervision, header))) {
    return verdict;
  }
  const { unverifiable } = verdict;
  return { ...divergedAt(supervision.generation, 'supervision'), unverifiable };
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
  return { ...(await verdictOf(supervision)), generation, head };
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
