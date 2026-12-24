import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';
import { db } from 'src/db';

import { DomainError, notFound } from '../errors';

const log = createDebug('naturali-engine:formationsDeployClaim');

/** The statuses a deploy holds while it runs; another deploy waits them out. */
const IN_FLIGHT_STATUSES = ['creating', 'updating'];

/**
 * Moves the formation to `updating` unless a deploy holds it. One conditional
 * UPDATE both checks and writes, so two concurrent claims cannot both pass.
 */
export const claimFormationUpdate = async (args: {
  formation: InstanceType<(typeof db)['Formation']>;
}): Promise<void> => {
  const { formation } = args;
  const [claimed] = await db.Formation.update(
    { status: 'updating' },
    {
      where: {
        id: formation.id as number,
        status: { [Op.notIn]: [...IN_FLIGHT_STATUSES, 'deleted'] },
      },
    }
  );
  await formation.reload();
  log(
    'claimFormationUpdate: formationId=%s claimed=%d status=%s',
    formation.publicId,
    claimed,
    formation.status
  );
  if (claimed === 1) return;
  if (IN_FLIGHT_STATUSES.includes(formation.status)) {
    throw new DomainError(
      'FORMATION_DEPLOY_IN_PROGRESS',
      `Formation '${formation.publicId}' is ${formation.status}; wait for that deploy to settle.`,
      { status: formation.status }
    );
  }
  throw notFound({ noun: 'Formation', id: formation.publicId });
};
