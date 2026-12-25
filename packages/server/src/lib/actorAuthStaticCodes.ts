import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import {
  hashSignInCode,
  normalizeSignInEmail,
  SIGN_IN_CODE_DIGITS,
} from './actorSignInCodeShape';
import type { Transaction } from './dbTransaction';
import { paginatedList } from './pagination';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { makeResourceAccessor } from './resourceAccessor';
import { rowSrn } from './srnNames';
import { isUniqueViolation } from './uniqueViolation';

const log = createDebug('naturali-engine:actor-auth');

const CODE_PATTERN = new RegExp(`^\\d{${SIGN_IN_CODE_DIGITS}}$`);

type StaticCodeRow = InstanceType<(typeof db)['ActorAuthStaticCode']> & {
  project?: InstanceType<(typeof db)['Project']>;
};

export const actorAuthStaticCodes = makeResourceAccessor<StaticCodeRow>({
  model: () => {
    return db.ActorAuthStaticCode;
  },
  includes: () => {
    return [{ model: db.Project, as: 'project' }];
  },
  label: 'Static code',
});

const invalid = (field: string, message: string) => {
  return new DomainError('VALIDATION_FAILED', message, { field });
};

/** Exactly as many digits as a delivered code, so any sign-in form takes it. */
export const parseStaticCode = (value: unknown): string => {
  if (typeof value !== 'string' || !CODE_PATTERN.test(value)) {
    throw invalid(
      'code',
      `code must be exactly ${SIGN_IN_CODE_DIGITS} digits.`
    );
  }
  return value;
};

/** `null` or absent: no expiry. A time already past is refused. */
export const parseStaticCodeExpiry = (value: unknown): Date | null => {
  if (value === undefined || value === null) return null;
  const expiresAt = typeof value === 'string' ? new Date(value) : null;
  if (!expiresAt || Number.isNaN(expiresAt.getTime())) {
    throw invalid('expires_at', 'expires_at must be an ISO 8601 date-time.');
  }
  if (expiresAt.getTime() <= Date.now()) {
    throw invalid('expires_at', 'expires_at must be in the future.');
  }
  return expiresAt;
};

const mapStaticCode = (row: StaticCodeRow) => {
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'actor_auth_static_code', row }),
    project_id: row.project?.publicId,
    email: row.email,
    expires_at: row.expiresAt,
    last_used_at: row.lastUsedAt,
    use_count: row.useCount,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

const exists = (email: string) => {
  return new DomainError(
    'STATIC_CODE_EXISTS',
    `The project already has a static code for ${email}.`,
    { field: 'email' }
  );
};

/** Saves `write`, turning the one-per-address index into its own error. */
const saveUnique = async <T>(args: {
  email: string;
  write: () => Promise<T>;
}): Promise<T> => {
  try {
    return await args.write();
  } catch (error) {
    if (isUniqueViolation(error)) throw exists(args.email);
    throw error;
  }
};

export const listStaticCodes = (args: {
  projectIds: ProjectScope;
  limit?: number;
  cursor?: string;
}) => {
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: { projectIds: args.projectIds },
    where: projectScopeWhere({ projectIds: args.projectIds }),
    order: [['createdAt', 'DESC']],
    model: db.ActorAuthStaticCode,
    query: ({ where, limit, order }) => {
      return db.ActorAuthStaticCode.findAll({
        where,
        include: [{ model: db.Project, as: 'project' }],
        order,
        limit,
      });
    },
    map: mapStaticCode,
  });
};

export const getStaticCode = async (args: { id: string }) => {
  return mapStaticCode(await actorAuthStaticCodes.getByPublicId(args));
};

export const createStaticCode = async (args: {
  projectId: number;
  email: unknown;
  code: unknown;
  expiresAt: unknown;
}) => {
  const email = normalizeSignInEmail(args.email);
  const code = parseStaticCode(args.code);
  const expiresAt = parseStaticCodeExpiry(args.expiresAt);
  log('createStaticCode: projectId=%d', args.projectId);
  const row = await saveUnique({
    email,
    write: () => {
      return db.ActorAuthStaticCode.create({
        projectId: args.projectId,
        email,
        codeHash: hashSignInCode({ projectId: args.projectId, code }),
        expiresAt,
      });
    },
  });
  return mapStaticCode(await actorAuthStaticCodes.reload(row));
};

/** Each field given replaces the stored one; `expires_at: null` clears it. */
export const updateStaticCode = async (args: {
  id: string;
  fields: { email?: unknown; code?: unknown; expires_at?: unknown };
}) => {
  const { fields } = args;
  if (Object.keys(fields).length === 0) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'An update carries none of email, code or expires_at.'
    );
  }
  const row = await actorAuthStaticCodes.getByPublicId({ id: args.id });
  const email =
    fields.email === undefined ? row.email : normalizeSignInEmail(fields.email);
  const changes = {
    email,
    ...(fields.code === undefined
      ? {}
      : {
          codeHash: hashSignInCode({
            projectId: row.projectId,
            code: parseStaticCode(fields.code),
          }),
        }),
    ...('expires_at' in fields
      ? { expiresAt: parseStaticCodeExpiry(fields.expires_at) }
      : {}),
  };
  log('updateStaticCode: id=%s', args.id);
  await saveUnique({
    email,
    write: () => {
      return row.update(changes);
    },
  });
  return mapStaticCode(row);
};

/** Idempotent: a formation teardown retries. */
export const deleteStaticCode = async (args: {
  id: string;
  missing: 'refuse' | 'ignore';
}): Promise<void> => {
  const row = await db.ActorAuthStaticCode.findOne({
    where: { publicId: args.id },
  });
  if (!row) {
    if (args.missing === 'ignore') return;
    throw notFound({ noun: 'Static code', id: args.id });
  }
  await row.destroy();
};

/** The code `email` signs in with now, if one is declared and unexpired. */
export const findActiveStaticCode = (args: {
  projectId: number;
  email: string;
}): Promise<{ id?: unknown; codeHash: string } | null> => {
  return db.ActorAuthStaticCode.findOne({
    where: {
      projectId: args.projectId,
      email: args.email,
      [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gt]: new Date() } }],
    },
  });
};

export const recordStaticCodeUse = async (args: {
  id: number;
  transaction: Transaction;
}): Promise<void> => {
  await db.ActorAuthStaticCode.increment('useCount', {
    where: { id: args.id },
    transaction: args.transaction,
  });
  await db.ActorAuthStaticCode.update(
    { lastUsedAt: new Date() },
    { where: { id: args.id }, transaction: args.transaction }
  );
};
