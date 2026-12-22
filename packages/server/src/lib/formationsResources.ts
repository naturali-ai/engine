import { db } from '../db';

/** A formation's ledger, in creation order. */
export const findFormationResources = (args: {
  formationId: number;
}): Promise<InstanceType<(typeof db)['FormationResource']>[]> => {
  return db.FormationResource.findAll({
    where: { formationId: args.formationId },
    order: [['id', 'ASC']],
  });
};
