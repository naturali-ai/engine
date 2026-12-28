import {
  digest,
  EVALUATOR,
  type JsonObject,
  type Kind,
  validateKind,
} from '@naturali/control';
import createDebug from 'debug';

import { db } from '../db';
import { DomainError, notFound } from '../errors';
import { databaseNow } from './databaseTime';
import { type Page, paginatedList } from './pagination';
import { type ProjectRef, writeInProject } from './projectHold';
import { type ProjectScope, projectScopeWhere } from './projectScope';
import { rowSrn } from './srnNames';
import { isUniqueViolationOf } from './uniqueViolation';
import { controlProblems, throwValidationProblems } from './validationProblems';

const log = createDebug('naturali-engine:supervisions');

type KindRow = InstanceType<(typeof db)['SupervisionKindVersion']>;

const VERSION_INDEX = 'supervision_kind_versions_project_id_key_version_unique';

const include = () => {
  return [{ model: db.Project, as: 'project' }];
};

/** A kind without its `content`, as a list shows it. */
const summarizeKind = (row: KindRow) => {
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'supervision_kind', row }),
    project_id: row.project.publicId,
    key: row.key,
    version: row.version,
    digest: row.digest,
    created_at: row.createdAt,
  };
};

const mapKind = (row: KindRow) => {
  return { ...summarizeKind(row), content: row.content };
};

type MappedKind = ReturnType<typeof mapKind>;

export const kindNotFound = (id: string) => {
  return notFound({ noun: 'Supervision kind', id });
};

/** By digest, those the rules here admit: a published version never changes. */
const admitted = new Set<string>();

export const isDecidable = (row: KindRow): boolean => {
  if (admitted.has(row.digest)) return true;
  if (!validateKind(row.content as JsonObject).kind) return false;
  admitted.add(row.digest);
  return true;
};

/** The kind to decide by. Another version of the server decides the rest. */
export const decidableKind = (row: KindRow): Kind => {
  if (isDecidable(row)) return row.content as Kind;
  throw new DomainError(
    'SUPERVISION_KIND_UNSUPPORTED',
    `This server decides by '${EVALUATOR}', which does not admit the kind '${row.key}@${row.version}'.`
  );
};

export const getSupervisionKind = async (args: {
  id: string;
}): Promise<MappedKind> => {
  log('getSupervisionKind: id=%s', args.id);
  const row = await db.SupervisionKindVersion.findOne({
    where: { publicId: args.id },
    include: include(),
  });
  if (!row) throw kindNotFound(args.id);
  return mapKind(row);
};

export const listSupervisionKinds = async (args: {
  projectIds: ProjectScope;
  key?: string;
  limit?: number;
  cursor?: string;
}): Promise<Page<ReturnType<typeof summarizeKind>>> => {
  const { limit, cursor, ...filters } = args;
  const { projectIds, key } = filters;
  log('listSupervisionKinds: projects=%o', projectIds);
  return paginatedList({
    limit,
    cursor,
    filters,
    where: {
      ...projectScopeWhere({ projectIds }),
      ...(key === undefined ? {} : { key }),
    },
    order: [['createdAt', 'DESC']],
    model: db.SupervisionKindVersion,
    query: ({ where, limit: rows, order }) => {
      return db.SupervisionKindVersion.findAll({
        where,
        attributes: { exclude: ['content'] },
        include: include(),
        order,
        limit: rows,
      });
    },
    map: summarizeKind,
  });
};

const publishedAs = async (
  args: ProjectRef & { key: string; version: number; digest: string }
): Promise<MappedKind | null> => {
  const { projectId, key, version } = args;
  const row = await db.SupervisionKindVersion.findOne({
    where: { projectId, key, version },
    include: include(),
  });
  if (!row) return null;
  if (row.digest === args.digest) return mapKind(row);
  throw new DomainError(
    'KIND_VERSION_EXISTS',
    `Version ${version} of '${key}' is already published with another content.`,
    { kind_id: row.publicId }
  );
};

/** The kind the content is, refused with everything that is wrong with it. */
export const validKind = (content: JsonObject): Kind => {
  const { kind, problems } = validateKind(content);
  if (kind) return kind;
  return throwValidationProblems({
    code: 'KIND_INVALID',
    subject: 'Kind',
    problems: controlProblems(problems),
    warnings: null,
  });
};

/** A version is published once. The same content again is the one published. */
export const publishSupervisionKind = async (
  args: ProjectRef & { content: JsonObject }
): Promise<{ kind: MappedKind; created: boolean }> => {
  const { projectId, projectPublicId, content } = args;
  const { key, version } = validKind(content);
  const named = { projectId, projectPublicId, key, version };
  const published = { ...named, digest: digest(content) };
  const existing = await publishedAs(published);
  if (existing) return { kind: existing, created: false };
  log('publishSupervisionKind: key=%s version=%d', key, version);
  try {
    const id = await writeInProject({
      projectId,
      projectPublicId,
      write: async (transaction) => {
        const row = await db.SupervisionKindVersion.create(
          { ...published, content, createdAt: await databaseNow(transaction) },
          { transaction }
        );
        return row.publicId;
      },
    });
    return { kind: await getSupervisionKind({ id }), created: true };
  } catch (error) {
    if (!isUniqueViolationOf({ error, index: VERSION_INDEX })) throw error;
    const winner = await publishedAs(published);
    if (!winner) throw error;
    return { kind: winner, created: false };
  }
};
