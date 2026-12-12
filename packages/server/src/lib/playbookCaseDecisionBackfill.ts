import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';

import { db } from '../db';
import { loggableError } from './loggableError';
import { advancePlaybookCase } from './playbookCascade';

const log = createDebug('naturali-engine:playbookCases');

const advanceWaitingCases = async (): Promise<number> => {
  const versions = await db.PlaybookVersion.findAll({
    where: db.sequelize.where(
      db.sequelize.fn(
        'strpos',
        db.sequelize.cast(db.sequelize.col('config'), 'text'),
        '"confirm"'
      ),
      { [Op.gt]: 0 }
    ),
    attributes: ['playbookId', 'version'],
  });
  let advanced = 0;
  for (const version of versions) {
    const cases = await db.PlaybookCase.findAll({
      where: {
        playbookId: version.playbookId,
        playbookVersion: version.version,
      },
      attributes: ['id'],
    });
    for (const row of cases) {
      try {
        await advancePlaybookCase({ caseDbId: row.id as number });
        advanced += 1;
      } catch (error) {
        log(
          'openWaitingPlaybookDecisions: case=%d failed %o',
          row.id,
          loggableError(error)
        );
      }
    }
  }
  return advanced;
};

/**
 * Advances every case pinned to a version holding a stored `confirm` node, so
 * a case that waited on a confirmation before decision nodes opens its
 * decision without waiting for its next write. Idempotent: an advance opens
 * only a decision that does not stand.
 * expand-contract: 2026-12-12-playbook-decision-nodes
 */
export const openWaitingPlaybookDecisions = async (): Promise<number> => {
  try {
    const advanced = await advanceWaitingCases();
    log('openWaitingPlaybookDecisions: advanced=%d', advanced);
    return advanced;
  } catch (error) {
    log('openWaitingPlaybookDecisions: failed %o', loggableError(error));
    return 0;
  }
};
