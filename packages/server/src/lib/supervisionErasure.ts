import { Op, Sequelize } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { databaseNow } from './databaseTime';
import type { Transaction } from './dbTransaction';
import { emitResourceEvent } from './eventBus';
import type { ListWhere } from './pagination';
import { principalColumns, type RecordedPrincipal } from './principals';
import {
  assertNoLegalHold,
  isUnderLegalHold,
  lockActions,
  lockHolds,
  type ProjectRef,
  writeInProject,
} from './projectHold';
import { creatorCommitmentOf } from './supervisionHistory';
import { isDecidable } from './supervisionKinds';
import {
  getSupervision,
  type MappedSupervision,
  type SupervisionRow,
} from './supervisions';

/**
 * The one module that erases what a supervision keeps. The rows stay, with what
 * their digests commit to, and the database refuses to erase half of one.
 */

const log = createDebug('naturali-engine:supervisions');

/** How many of the open ones a refusal names. */
const MAX_NAMED = 100;

const NULL = Sequelize.literal('NULL');

/** The database refuses to erase a row again. */
const KEPT = { contentRedactedAt: null };

type Redaction = ReturnType<typeof redactionOf>;

const redactionOf = (args: { principal: RecordedPrincipal; at: Date }) => {
  const { principal, at } = args;
  return {
    contentRedactedAt: at,
    ...principalColumns({ prefix: 'contentRedactedBy', principal }),
  };
};

export type Erasing = {
  projectPublicId: string;
  redaction: Redaction;
  transaction: Transaction;
};

const announce = async (
  args: Erasing & { row: SupervisionRow }
): Promise<void> => {
  const { row, projectPublicId, transaction } = args;
  const { publicId: id, projectId, generation, head, status } = row;
  await emitResourceEvent({
    transaction,
    type: 'supervisions.content_purged',
    projectId,
    projectPublicId,
    resourceType: 'supervision',
    resourceId: id,
    data: { id, project_id: projectPublicId, generation, digest: head, status },
  });
};

/** Up to a generation: an event sent again is told by the record after it. */
export const eraseRecords = async (
  args: Erasing & { supervisionId: number; through: number }
): Promise<void> => {
  const { supervisionId, through, redaction, transaction } = args;
  await db.SupervisionRecord.update(
    {
      eventId: NULL,
      input: NULL,
      principal: NULL,
      action: NULL,
      memory: NULL,
      salts: NULL,
      ...redaction,
    },
    {
      where: { ...KEPT, supervisionId, generation: { [Op.lte]: through } },
      transaction,
    }
  );
};

/** The records first: the row is erased only when none keeps its content. */
export const eraseSupervision = async (
  args: Erasing & { row: SupervisionRow }
): Promise<void> => {
  const { row, redaction, transaction } = args;
  const supervisionId = row.id;
  await eraseRecords({ ...args, supervisionId, through: row.generation });
  await db.Supervision.update(
    {
      subject: NULL,
      config: NULL,
      configSalt: NULL,
      creator: NULL,
      creatorSalt: NULL,
      memory: NULL,
      creatorCommitment: creatorCommitmentOf(row),
      ...redaction,
    },
    { where: { id: row.id }, transaction }
  );
  await db.SupervisionWatch.destroy({ where: { supervisionId }, transaction });
  await announce(args);
};

/** Those that may still decide. One of a kind unknown here never will. */
const openAmong = (rows: SupervisionRow[]): SupervisionRow[] => {
  return rows.filter(({ closedAt, kind }) => {
    return closedAt === null && isDecidable(kind);
  });
};

const idsOf = (rows: SupervisionRow[]): string[] => {
  return rows.slice(0, MAX_NAMED).map(({ publicId }) => {
    return publicId;
  });
};

const assertNoneOpen = (rows: SupervisionRow[]): void => {
  const open = openAmong(rows);
  if (open.length === 0) return;
  throw new DomainError(
    'SUPERVISION_OPEN',
    'What an open supervision keeps is not erased: it still decides by it.',
    { supervision_ids: idsOf(open) }
  );
};

/** Held in one order, so that two who ask for several never cross. */
export const supervisionsHeld = async (args: {
  where: ListWhere;
  limit?: number;
  transaction: Transaction;
}): Promise<SupervisionRow[]> => {
  return db.Supervision.findAll({
    ...args,
    include: [{ model: db.SupervisionKindVersion, as: 'kind' }],
    order: [['id', 'ASC']],
    lock: { level: args.transaction.LOCK.UPDATE, of: db.Supervision },
  });
};

type Purge = ProjectRef & { principal: RecordedPrincipal };

/** An erasure of the project, which no hold is made beside. */
export const eraseInProject = <T>(
  args: Purge & {
    erase: (erasing: Erasing) => Promise<T>;
  }
): Promise<T> => {
  const { projectId, projectPublicId, principal, erase } = args;
  return writeInProject({
    projectId,
    projectPublicId,
    write: async (transaction) => {
      await lockHolds({ projectId, transaction });
      const at = await databaseNow(transaction);
      const redaction = redactionOf({ principal, at });
      return erase({ projectPublicId, redaction, transaction });
    },
  });
};

export const purgeSupervisionContent = async (args: {
  supervision: SupervisionRow;
  principal: RecordedPrincipal;
}): Promise<MappedSupervision> => {
  const { supervision, principal } = args;
  const { id, publicId, projectId, project } = supervision;
  log('purgeSupervisionContent: id=%s', publicId);
  await eraseInProject({
    projectId,
    projectPublicId: project.publicId,
    principal,
    erase: async (erasing) => {
      const { transaction } = erasing;
      const rows = await supervisionsHeld({ where: { id }, transaction });
      const kept = rows.filter(({ contentRedactedAt }) => {
        return contentRedactedAt === null;
      });
      if (kept.length === 0) return;
      await assertNoLegalHold({ projectId, transaction });
      assertNoneOpen(kept);
      for (const row of kept) await eraseSupervision({ ...erasing, row });
    },
  });
  return getSupervision(publicId);
};

type Subject = { projectId: number; subject: string };

/**
 * Of the subject, or reading it: the memory may have what was observed. An
 * erased one is about nobody, whoever asks for the code it has instead.
 */
const aboutSubject = ({ projectId, subject }: Subject) => {
  const watching = `"Supervision"."id" IN (
    SELECT supervision_id FROM supervision_watches
     WHERE project_id = ${db.sequelize.escape(projectId)}
       AND subject = ${db.sequelize.escape(subject)})`;
  return {
    ...KEPT,
    projectId,
    [Op.or]: [{ subject }, Sequelize.literal(watching)],
  };
};

/**
 * A stream with nothing left to say is found no more. What is left is among the
 * last: looked for from there, it is not behind all that was erased.
 */
const HAS_NONE = Sequelize.literal(`(
  SELECT id FROM observations
   WHERE stream_id = "observation_streams"."id"
     AND content_redacted_at IS NULL
   ORDER BY stream_seq DESC LIMIT 1) IS NULL`);

/** The streams are held first: who records waits, and then finds what is left. */
export const eraseObservations = async (
  args: Erasing & {
    streams: ListWhere;
    /** Of those streams, all unless told. */
    observations?: ListWhere;
  }
): Promise<number> => {
  const { redaction, transaction } = args;
  const streams = await db.ObservationStream.findAll({
    attributes: ['id'],
    where: args.streams,
    order: [['id', 'ASC']],
    lock: transaction.LOCK.UPDATE,
    transaction,
  });
  const ids = streams.map(({ id }) => {
    return id;
  });
  const [erased] = await db.Observation.update(
    {
      value: NULL,
      valueSalt: NULL,
      revision: NULL,
      causation: NULL,
      observerType: NULL,
      observerId: NULL,
      observerIdentity: NULL,
      observerSalt: NULL,
      idempotencyKey: NULL,
      ...redaction,
    },
    { where: { ...KEPT, ...args.observations, streamId: ids }, transaction }
  );
  await db.ObservationStream.update(
    { subject: NULL, observerIdentity: NULL },
    { where: { [Op.and]: [{ id: ids }, HAS_NONE] }, transaction }
  );
  return erased;
};

type Purged = {
  project_id: string;
  supervisions: number;
  observations: number;
};

export const purgeSubject = async (
  args: Purge & { subject: string }
): Promise<Purged> => {
  const { projectId, projectPublicId, subject } = args;
  log('purgeSubject: projectId=%d', projectId);
  return eraseInProject({
    ...args,
    erase: async (erasing) => {
      const { transaction } = erasing;
      await assertNoLegalHold({ projectId, transaction });
      // Nobody decides by a reading that is being erased, one opened now too.
      await lockActions({ projectId, transaction });
      const where = aboutSubject({ projectId, subject });
      const rows = await supervisionsHeld({ where, transaction });
      assertNoneOpen(rows);
      for (const row of rows) await eraseSupervision({ ...erasing, row });
      const observations = await eraseObservations({
        ...erasing,
        streams: { projectId, subject },
      });
      return {
        project_id: projectPublicId,
        supervisions: rows.length,
        observations,
      };
    },
  });
};

type PurgePreview = Purged & {
  open_supervisions: string[];
  legal_hold: boolean;
};

/** What the purge would erase now, and what would refuse it. */
export const previewSubjectPurge = async (
  args: ProjectRef & { subject: string }
): Promise<PurgePreview> => {
  const { projectId, projectPublicId, subject } = args;
  log('previewSubjectPurge: projectId=%d', projectId);
  const rows = await db.Supervision.findAll({
    attributes: ['id', 'publicId', 'closedAt'],
    where: aboutSubject({ projectId, subject }),
    include: [{ model: db.SupervisionKindVersion, as: 'kind' }],
    order: [['id', 'ASC']],
  });
  const observations = await db.Observation.count({
    where: { ...KEPT, projectId, '$stream.subject$': subject },
    include: [{ model: db.ObservationStream, as: 'stream' }],
  });
  return {
    project_id: projectPublicId,
    supervisions: rows.length,
    observations,
    open_supervisions: idsOf(openAmong(rows)),
    legal_hold: await isUnderLegalHold({ projectId }),
  };
};
