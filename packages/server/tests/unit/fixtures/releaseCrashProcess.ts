/**
 * Deletes or purges what `RELEASE_CRASH_TARGET` names and dies with `SIGKILL`
 * as its transaction commits, before anything runs after it.
 */
import { App } from '@ttoss/http-server';
import { db, initializeDatabase } from 'src/db';
import { deleteAgent } from 'src/lib/agentDelete';
import { purgeTraceContent } from 'src/lib/contentPurge';
import { destroyConversation } from 'src/lib/conversationTurnDocuments';
import { deleteDocument } from 'src/lib/documentDeletion';
import { deleteProject } from 'src/lib/projects';

type HookOptions = {
  transaction?: { afterCommit: (fn: () => void) => void } | null;
};

const dieOnCommit = (_target: unknown, options: HookOptions): void => {
  options.transaction?.afterCommit(() => {
    process.kill(process.pid, 'SIGKILL');
  });
};

const start = async (): Promise<void> => {
  await initializeDatabase(new App());
  db.sequelize.addHook('afterDestroy', dieOnCommit);
  db.sequelize.addHook('afterBulkDestroy', (options) => {
    dieOnCommit(null, options);
  });
  process.stdout.write('working\n');
  const [kind, id] = (process.env.RELEASE_CRASH_TARGET ?? '').split(':');
  if (kind === 'conversation') {
    await destroyConversation({
      conversationId: Number(id),
      announce: async () => {},
    });
  } else if (kind === 'document') {
    await deleteDocument({ id });
  } else if (kind === 'trace-purge') {
    // A purge updates its rows and destroys none.
    db.sequelize.addHook('afterBulkUpdate', (options) => {
      dieOnCommit(null, options);
    });
    await purgeTraceContent({
      owner: 'any',
      traceId: id,
      principal: {
        principalType: 'system',
        principalId: 'crash',
        actsFor: null,
      },
    });
  } else if (kind === 'agent') {
    await deleteAgent({ id, force: true });
  } else if (kind === 'project') {
    await deleteProject({ id, force: true });
  }
  process.exit(0);
};

void start();
