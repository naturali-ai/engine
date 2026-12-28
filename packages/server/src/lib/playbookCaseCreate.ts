import createDebug from 'debug';

import { db } from '../db';
import { resolveOwnerActorDbId } from './actorOwnership';
import { currentActorId } from './actorResolution';
import { advancePlaybookCase } from './playbookCascade';
import type { CanAnswerDecision } from './playbookCaseDecisions';
import { type PlaybookCaseView, standingCaseNodes } from './playbookCaseNodes';
import {
  findOrInsertReusableCase,
  readReuseExisting,
  type Reusable,
  withActorUpstreams,
} from './playbookCaseReuse';
import { readCaseBindings, writeCaseBindings } from './playbookCaseUpstreams';
import {
  type AnsweredPlaybookCase,
  answerPlaybookCase,
} from './playbookCaseWait';
import type { PlaybookDefinition } from './playbookDefinition';
import { playbooks } from './playbooks';
import { resolveCaseSubject } from './playbookSubject';
import { parsePlaybookDefinition } from './playbookWire';

const log = createDebug('naturali-engine:playbookCases');

/** The bindings a create writes; a reusing create fills them from the actor. */
const createBindings = async (args: {
  playbook: { projectId: number };
  definition: PlaybookDefinition;
  raw: unknown;
  actorDbId: number | null;
  reusable: Reusable | null;
  canRead: (casePublicId: string) => Promise<boolean>;
}) => {
  const { definition } = args;
  return readCaseBindings({
    definition,
    raw: await withActorUpstreams({
      definition,
      raw: args.raw,
      reusable: args.reusable,
    }),
    bound: [],
    projectId: args.playbook.projectId,
    actorDbId: args.actorDbId,
    canRead: args.canRead,
  });
};

/**
 * A case runs on the version it was created on; editing the playbook later
 * never reshapes it.
 */
const insertCase = (args: {
  playbook: Awaited<ReturnType<typeof playbooks.getByPublicId>>;
  subject: string;
  actorDbId: number | null;
  reusable: Reusable | null;
  bindings: Awaited<ReturnType<typeof createBindings>>;
}) => {
  const { playbook, subject } = args;
  return db.sequelize.transaction(async (transaction) => {
    const row = await db.PlaybookCase.create(
      {
        projectId: playbook.projectId,
        playbookId: playbook.id as number,
        playbookVersion: playbook.version,
        subject,
        actorId: args.actorDbId,
        reusableSubject: args.reusable ? subject : null,
      },
      { transaction }
    );
    await writeCaseBindings({
      caseDbId: row.id as number,
      bindings: args.bindings,
      transaction,
    });
    return row;
  });
};

export const createPlaybookCase = async (args: {
  projectIds?: number[];
  playbookId: string;
  subject: unknown;
  /** The owner; a request serving an actor names it (`servedCreateActor`). */
  actorId: unknown;
  upstreams?: unknown;
  /** Whether the caller may read a case it binds as an upstream. */
  canReadCase: (casePublicId: string) => Promise<boolean>;
  canAnswerDecision: CanAnswerDecision;
  /** Return the actor's case on this subject instead, when one exists. */
  reuseExisting: unknown;
  view: PlaybookCaseView;
}): Promise<{ created: boolean; playbookCase: AnsweredPlaybookCase }> => {
  log('createPlaybookCase: playbookId=%s', args.playbookId);
  const reuse = readReuseExisting({
    reuseExisting: args.reuseExisting,
    actorId: args.actorId,
  });

  const playbook = await playbooks.getByPublicId({
    projectIds: args.projectIds,
    id: args.playbookId,
  });
  const actorId =
    typeof args.actorId === 'string'
      ? await currentActorId(args.actorId)
      : args.actorId;
  const actorDbId = await resolveOwnerActorDbId({
    actorId,
    projectId: playbook.projectId,
    projectLabel: "the playbook's project",
  });
  const definition = parsePlaybookDefinition({
    definition: playbook.definition,
  });
  const subject = resolveCaseSubject({
    declared: definition.subject,
    subject: args.subject,
    actorId,
  });
  // A declared subject is the actor's key: every create reuses.
  const reusable =
    (reuse || definition.subject) && actorDbId !== null
      ? { playbookId: playbook.id as number, actorDbId, subject }
      : null;
  const bindings = await createBindings({
    playbook,
    definition,
    raw: args.upstreams,
    actorDbId,
    reusable,
    canRead: args.canReadCase,
  });
  const insert = () => {
    return insertCase({ playbook, subject, actorDbId, reusable, bindings });
  };
  const { row, created } = reusable
    ? await findOrInsertReusableCase({ reusable, insert })
    : { row: await insert(), created: true };

  if (created) {
    log('createPlaybookCase: created id=%s', row.publicId);
    await advancePlaybookCase({ caseDbId: row.id as number });
  }
  return {
    created,
    playbookCase: await answerPlaybookCase({
      row,
      wait: false,
      canAnswerDecision: args.canAnswerDecision,
      changes:
        args.view === 'changes'
          ? { select: standingCaseNodes, opening: true }
          : null,
    }),
  };
};
