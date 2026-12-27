import createDebug from 'debug';

import { db } from '../db';
import { DomainError } from '../errors';
import { projectSubject } from './callSubject';
import { systemPath } from './filePaths';
import { deleteFile, upsertFileByPath } from './files';
import { loggableError } from './loggableError';
import { isPlainObject } from './plainObject';
import { playbookCases } from './playbookCases';
import { PLAYBOOK_EXPORT_FORMATS } from './playbookDefinition';
import { resolveRunAs } from './playbookExecutionWork';
import { assertStorageQuota } from './quotaStorage';
import {
  INTERNAL_FAILURE,
  type StoredError,
  toStoredError,
} from './storedError';
import { runToolDispatch } from './tasksDispatch';
import type { WorkAuthority } from './workAuthority';

const log = createDebug('naturali-engine:playbookExports');

type ExportRow = InstanceType<(typeof db)['PlaybookExport']>;

/** The case an export renders, as the render needs it. */
type ExportCase = {
  publicId: string;
  subject: string;
  projectId: number;
  projectPublicId: string;
};

type ToolFile = { contentType: string; filename?: string; dataBase64: string };

/** A tool's file: the shape an http tool answers with `response_mode: base64`. */
const readToolFile = (result: unknown): ToolFile => {
  if (
    isPlainObject(result) &&
    typeof result.content_type === 'string' &&
    typeof result.data_base64 === 'string'
  ) {
    return {
      contentType: result.content_type.split(';')[0].trim().toLowerCase(),
      ...(typeof result.filename === 'string' && { filename: result.filename }),
      dataBase64: result.data_base64,
    };
  }
  throw new DomainError(
    'PLAYBOOK_EXPORT_FAILED',
    'The transformation tool answered no file: it must answer with `execute.response_mode: base64`.'
  );
};

/** Calls the transformation's tool on the revision's value and files what it answers. */
const renderFile = async (args: {
  exported: ExportRow;
  exportCase: ExportCase;
  authority: WorkAuthority;
}): Promise<number> => {
  const { exported, exportCase } = args;
  const entry = await db.PlaybookEntry.findOne({
    where: { caseId: exported.caseId, revision: exported.revision },
  });
  const context: Record<string, unknown> = {
    case_id: exportCase.publicId,
    subject: exportCase.subject,
    node_id: exported.node,
    revision: exported.revision,
    output: entry!.value,
  };
  const dispatched = await runToolDispatch({
    toolId: exported.toolId,
    inputMapping: Object.fromEntries(
      Object.keys(context).map((key) => {
        return [key, { var: key }];
      })
    ),
    projectId: exportCase.projectId,
    taskPublicId: exported.publicId,
    taskContext: context,
    authority: args.authority,
  });

  const file = readToolFile(dispatched.result);
  const expected =
    PLAYBOOK_EXPORT_FORMATS[
      exported.format as keyof typeof PLAYBOOK_EXPORT_FORMATS
    ];
  if (file.contentType !== expected) {
    throw new DomainError(
      'PLAYBOOK_EXPORT_FORMAT_MISMATCH',
      `The transformation tool answered ${file.contentType}, not ${exported.format}.`,
      { format: exported.format, content_type: file.contentType }
    );
  }

  const fileBuffer = Buffer.from(file.dataBase64, 'base64');
  await assertStorageQuota({
    subject: projectSubject({
      projectId: exportCase.projectId,
      apiKeyPublicId: null,
    }),
    organizationCap: 'refuses',
    addedBytes: fileBuffer.length,
  });
  const stored = await upsertFileByPath({
    projectId: exportCase.projectId,
    projectPublicId: exportCase.projectPublicId,
    // Under the case's directory, which its delete releases.
    path: systemPath({
      module: 'playbooks',
      leaf: `${exportCase.publicId}/${exported.node}/${exported.revision}/${exported.publicId}.${exported.format}`,
    }),
    fileBuffer,
    contentType: file.contentType,
    filename: file.filename ?? `${exported.transformation}.${exported.format}`,
  });
  const row = await db.File.findOne({
    where: { publicId: stored.id },
    attributes: ['id'],
  });
  return row!.id as number;
};

const INTERRUPTED: StoredError = {
  code: 'PLAYBOOK_EXPORT_INTERRUPTED',
  message:
    'The worker rendering this export stopped after its tool was called.',
};

type ExportSettlement = { fileId: number } | { error: StoredError };

/**
 * Settles a `running` export once. A file rendered for one settled meanwhile,
 * as interrupted or by its case's delete, is deleted: no export holds it, and
 * nothing else would reach it.
 */
const settleExport = async (args: {
  exportId: number;
  settlement: ExportSettlement;
}): Promise<void> => {
  const { settlement } = args;
  const [settled] = await db.PlaybookExport.update(
    {
      ...settlement,
      status: 'fileId' in settlement ? 'completed' : 'failed',
      finishedAt: new Date(),
    },
    { where: { id: args.exportId, status: 'running' } }
  );
  if (settled === 0 && 'fileId' in settlement) {
    const file = await db.File.findByPk(settlement.fileId, {
      attributes: ['publicId'],
    });
    if (file) await deleteFile({ id: file.publicId });
  }
};

/** Marks the export started; false when another worker marked it first. */
const markStarted = async (exported: ExportRow): Promise<boolean> => {
  const [started] = await db.PlaybookExport.update(
    { startedAt: new Date() },
    { where: { id: exported.id as number, status: 'running', startedAt: null } }
  );
  return started === 1;
};

/** Renders under the case's version grant, as the request that recorded it checked. */
const renderForCase = async (exported: ExportRow): Promise<number> => {
  const row = await playbookCases.reload(
    (await db.PlaybookCase.findByPk(exported.caseId))!
  );
  const { authority } = await resolveRunAs({ row });
  return renderFile({
    exported,
    authority,
    exportCase: {
      publicId: row.publicId,
      subject: row.subject,
      projectId: row.projectId,
      projectPublicId: row.project.publicId,
    },
  });
};

/**
 * Renders the export a queue item names and settles it; whatever stops the
 * render is the export's `error`. One found started was rendering in a worker
 * that stopped, and fails as interrupted rather than calling its tool twice:
 * the tool may have done more than answer a file.
 */
export const renderQueuedExport = async (args: {
  exportId: number;
}): Promise<void> => {
  const exported = await db.PlaybookExport.findByPk(args.exportId);
  // Settled, or its case deleted.
  if (!exported || exported.status !== 'running') return;
  if (exported.startedAt) {
    log('renderQueuedExport: %s interrupted', exported.publicId);
    await settleExport({ ...args, settlement: { error: INTERRUPTED } });
    return;
  }
  if (!(await markStarted(exported))) return;
  log('renderQueuedExport: %s', exported.publicId);
  let settlement: ExportSettlement;
  try {
    settlement = { fileId: await renderForCase(exported) };
  } catch (error) {
    log(
      'renderQueuedExport: %s failed %o',
      exported.publicId,
      loggableError(error)
    );
    settlement = {
      error: toStoredError({
        error,
        opaque: INTERNAL_FAILURE,
        label: 'playbook export',
      }),
    };
  }
  await settleExport({ ...args, settlement });
};

/** Fails an export whose item ran out of attempts. */
export const failQueuedExport = async (args: {
  exportId: number;
  error: StoredError;
}): Promise<void> => {
  await settleExport({
    exportId: args.exportId,
    settlement: { error: args.error },
  });
};
