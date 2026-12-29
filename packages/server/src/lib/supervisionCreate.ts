import { randomBytes } from 'node:crypto';

import {
  authorize,
  CLOSE,
  commitPrincipal,
  type JsonObject,
  type Kind,
  openSupervision,
  type Sender,
  validateConfig,
  watchedReadings,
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
import { identitiesOf } from './identifiedPrincipal';
import { type ProjectRef, writeInProject } from './projectHold';
import { decidableKind, kindNotFound } from './supervisionKinds';
import { assertSeparateRoles } from './supervisionRoles';
import { getSupervision, type MappedSupervision } from './supervisions';
import { isUniqueViolationOf } from './uniqueViolation';
import { controlProblems, throwValidationProblems } from './validationProblems';

const log = createDebug('naturali-engine:supervisions');

type KindRow = InstanceType<(typeof db)['SupervisionKindVersion']>;
type Watch = { subject: string; name: string; observerIdentity: string };

/** As long as an observation's, and as an index row holds. */
const MAX_SUBJECT_LENGTH = 512;

/** As an index row holds beside the subject. */
const MAX_IDENTITY_LENGTH = 512;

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

const assertLength = (args: {
  what: string;
  text: string;
  max: number;
  at: string;
}): void => {
  const { what, text, max, at } = args;
  if (Array.from(text).length <= max) return;
  const message = `${what} has at most ${max} characters`;
  refuseConfig([{ code: 'too_long', at, message }]);
};

const assertSubject = (args: { subject: string; at: string }): void => {
  const { subject: text, at } = args;
  assertLength({ what: 'a subject', text, max: MAX_SUBJECT_LENGTH, at });
};

const assertIdentity = (text: string): void => {
  const what = 'the identity of an observer';
  assertLength({ what, text, max: MAX_IDENTITY_LENGTH, at: '/roles' });
};

/** The readings that wake the supervision. */
const watchesOf = async (args: {
  kind: Kind;
  config: JsonObject;
}): Promise<Watch[]> => {
  const watches = new Map<string, Watch>();
  for (const { at, subject, name, observers } of watchedReadings(args)) {
    assertSubject({ subject, at });
    // Only as the first is the holder one who observes: `vouchedBy`. A key
    // that is deleted has no owner, and is itself.
    const identities = await identitiesOf(observers);
    const keyIds = observers.flatMap(({ type, id }) => {
      return type === 'api_key' ? [id] : [];
    });
    const first = identities.map(([identity]) => {
      return identity;
    });
    for (const observerIdentity of [...first, ...keyIds]) {
      assertIdentity(observerIdentity);
      const key = JSON.stringify([subject, name, observerIdentity]);
      watches.set(key, { subject, name, observerIdentity });
    }
  }
  return [...watches.values()];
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
  const publicId = generatePublicId(PUBLIC_ID_PREFIXES.supervision);
  const createdAt = await databaseNow(transaction);
  const configSalt = randomBytes(16);
  const salt = randomBytes(16);
  const creatorCommitment = {
    kind: creator.kind,
    commitment: commitPrincipal({ principal: creator, salt }),
  };
  const { supervision } = openSupervision({
    supervision_id: publicId,
    kind: kindRow.content as JsonObject,
    config,
    config_salt: configSalt,
    creator: creatorCommitment,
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
      creatorCommitment,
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
  const watches = await watchesOf({ kind, config });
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
