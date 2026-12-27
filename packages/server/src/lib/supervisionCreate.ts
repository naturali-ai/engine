import { randomBytes } from 'node:crypto';

import {
  authorize,
  CLOSE,
  commitPrincipal,
  evaluate,
  ExpressionError,
  type JsonObject,
  type JsonValue,
  type Kind,
  openSupervision,
  type Sender,
  validateConfig,
} from '@naturali/control';
import {
  generatePublicId,
  PUBLIC_ID_PREFIXES,
} from '@naturali/engine-postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { databaseNow } from './databaseTime';
import type { Transaction } from './dbTransaction';
import { type ProjectRef, writeInProject } from './projectHold';
import { decidableKind, kindNotFound } from './supervisionKinds';
import { assertSeparateRoles } from './supervisionRoles';
import { getSupervision, type MappedSupervision } from './supervisions';
import { isUniqueViolationOf } from './uniqueViolation';
import { controlProblems, throwValidationProblems } from './validationProblems';

const log = createDebug('naturali-engine:supervisions');

type KindRow = InstanceType<(typeof db)['SupervisionKindVersion']>;
type Watch = { subject: string; name: string };

/** As long as an observation's, and as an index row holds. */
const MAX_SUBJECT_LENGTH = 512;

/** Each reading wakes everyone who reads its subject and name. */
const MAX_READERS = 10_000;

const SUBJECT_INDEX = 'supervisions_project_id_kind_key_subject_unique';

const refuseConfig = (
  problems: { code: string; at: string; message: string }[]
): never => {
  return throwValidationProblems({
    code: 'SUPERVISION_CONFIG_INVALID',
    subject: 'Config',
    problems: controlProblems(problems),
    warnings: null,
  });
};

/** The subject the config gives, or null if it gives none to read. */
const subjectOf = (args: {
  expression: JsonValue;
  config: JsonObject;
}): string | null => {
  const { expression, config } = args;
  try {
    const subject = evaluate({ expression, scope: { config } });
    return typeof subject === 'string' && subject !== '' ? subject : null;
  } catch (error) {
    if (error instanceof ExpressionError) return null;
    throw error;
  }
};

const assertSubject = (args: { subject: string; at: string }): void => {
  const { subject, at } = args;
  if (Array.from(subject).length <= MAX_SUBJECT_LENGTH) return;
  const message = `a subject has at most ${MAX_SUBJECT_LENGTH} characters`;
  refuseConfig([{ code: 'too_long', at, message }]);
};

/** The readings that wake the supervision. */
const watchesOf = (args: { kind: Kind; config: JsonObject }): Watch[] => {
  const watches = new Map<string, Watch>();
  for (const [index, { observation }] of args.kind.inputs.entries()) {
    const subject = subjectOf({
      expression: observation.subject,
      config: args.config,
    });
    if (subject === null) continue;
    assertSubject({ subject, at: `/inputs/${index}/observation/subject` });
    const { name } = observation;
    watches.set(JSON.stringify([subject, name]), { subject, name });
  }
  return [...watches.values()];
};

/** Two at the limit may both pass: it bounds a cost, and no rule reads it. */
const assertReaders = async (args: {
  projectId: number;
  watches: Watch[];
  transaction: Transaction;
}): Promise<void> => {
  const { projectId, watches, transaction } = args;
  const [rows] = await db.sequelize.query(
    `SELECT asked.subject, asked.name
       FROM json_to_recordset(:watches) AS asked(subject text, name text)
      WHERE (
        SELECT count(*) FROM supervision_watches watch
          JOIN supervisions ON supervisions.id = watch.supervision_id
         WHERE watch.project_id = :projectId AND watch.subject = asked.subject
           AND watch.name = asked.name AND supervisions.closed_at IS NULL
      ) >= :max LIMIT 1`,
    {
      replacements: {
        projectId,
        watches: JSON.stringify(watches),
        max: MAX_READERS,
      },
      transaction,
    }
  );
  const [full] = rows as Watch[];
  if (!full) return;
  throw new DomainError(
    'SUPERVISION_READERS_EXCEEDED',
    `${MAX_READERS} open supervisions already read this subject and name.`,
    { subject: full.subject, name: full.name }
  );
};

const findKind = async (args: {
  projectId: number;
  key: string;
  version: number;
}): Promise<KindRow> => {
  const row = await db.SupervisionKindVersion.findOne({ where: args });
  if (row) return row;
  const { key, version } = args;
  throw kindNotFound(`${key}@${version}`);
};

const acceptConfig = async (args: {
  kind: Kind;
  config: JsonObject;
  creator: Sender;
}): Promise<void> => {
  const { kind, config, creator } = args;
  const { memory, problems } = validateConfig({ kind, config });
  if (!memory) refuseConfig(problems);
  const verdict = authorize({
    kind,
    config,
    type: CLOSE,
    principal: creator,
  });
  if (verdict === 'forbidden') {
    throw new DomainError(
      'SUPERVISION_ROLE_FORBIDDEN',
      'Only who the config makes a provisioner creates the supervision.'
    );
  }
  await assertSeparateRoles({ kind, config });
};

const insert = async (
  args: Pick<ProjectRef, 'projectId'> & {
    kindRow: KindRow;
    config: JsonObject;
    creator: Sender;
    watches: Watch[];
    transaction: Transaction;
  }
): Promise<string> => {
  const { projectId, kindRow, config, creator, watches, transaction } = args;
  const subject = String(config.subject);
  await assertReaders({ projectId, watches, transaction });
  const publicId = generatePublicId(PUBLIC_ID_PREFIXES.supervision);
  const createdAt = await databaseNow(transaction);
  const configSalt = randomBytes(16);
  const salt = randomBytes(16);
  const commitment = commitPrincipal({ principal: creator, salt });
  const { supervision } = openSupervision({
    supervision_id: publicId,
    kind: kindRow.content as JsonObject,
    config,
    config_salt: configSalt,
    creator: { kind: creator.kind, commitment },
    created_at: createdAt.toISOString(),
  });
  const { id: supervisionId } = await db.Supervision.create(
    {
      publicId,
      projectId,
      kindVersionId: kindRow.id,
      kindKey: kindRow.key,
      subject,
      config,
      configSalt: configSalt.toString('hex'),
      configDigest: supervision.config_commitment,
      creator,
      creatorSalt: salt.toString('hex'),
      createdAt,
      head: supervision.head,
      memory: supervision.memory,
    },
    { transaction }
  );
  await db.SupervisionWatch.bulkCreate(
    watches.map((watch) => {
      return { ...watch, supervisionId, projectId };
    }),
    { transaction }
  );
  return publicId;
};

export const createSupervision = async (
  args: ProjectRef & {
    creator: Sender;
    kind: { key: string; version: number };
    config: JsonObject;
  }
): Promise<MappedSupervision> => {
  const { projectId, projectPublicId, creator, config } = args;
  const { key, version } = args.kind;
  log('createSupervision: kind=%s version=%d', key, version);
  const kindRow = await findKind({ projectId, key, version });
  const kind = decidableKind(kindRow);
  await acceptConfig({ kind, config, creator });
  assertSubject({ subject: String(config.subject), at: '/subject' });
  const watches = watchesOf({ kind, config });
  try {
    const id = await writeInProject({
      projectId,
      projectPublicId,
      write: (transaction) => {
        const accepted = { projectId, kindRow, config, creator, watches };
        return insert({ ...accepted, transaction });
      },
    });
    return await getSupervision(id);
  } catch (error) {
    if (!isUniqueViolationOf({ error, index: SUBJECT_INDEX })) throw error;
    throw new DomainError(
      'SUPERVISION_SUBJECT_TAKEN',
      `An open supervision of '${key}' already has this subject.`
    );
  }
};
