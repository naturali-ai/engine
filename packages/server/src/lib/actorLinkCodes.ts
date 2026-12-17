import createDebug from 'debug';

import { db } from '../db';
import {
  findActorIdentity,
  identityAlreadyLinked,
  type IdentitySource,
  linkIdentityInTransaction,
  mapActorIdentity,
} from './actorIdentityStore';
import { actors } from './actors';
import { checkActorSignInCode, spendActorSignInCode } from './actorSignInCodes';
import type { Transaction } from './dbTransaction';

const log = createDebug('naturali-engine:actor-auth');

/**
 * Spends a link code of `email` and adds `email:<address>` to the actor, as
 * `POST /actors/{actor_id}/identities` does: `created: false` when the actor
 * already holds it, `IDENTITY_ALREADY_LINKED` (the code kept) when another does.
 */
export const linkEmailIdentity = async (args: {
  projectId: number;
  actorPublicId: string;
  email: unknown;
  code: unknown;
  source: IdentitySource;
}) => {
  const checked = await checkActorSignInCode({
    projectId: args.projectId,
    email: args.email,
    code: args.code,
    purpose: 'link',
  });
  const actor = await actors.getByPublicId({
    id: args.actorPublicId,
    projectIds: [args.projectId],
  });
  const identity = `email:${checked.email}`;
  log('linkEmailIdentity: actor=%s', args.actorPublicId);
  const linked = await db.sequelize.transaction(
    async (transaction: Transaction) => {
      const held = await findActorIdentity({
        projectId: args.projectId,
        identity,
        transaction,
      });
      if (held && held.actorId !== actor.id) {
        throw identityAlreadyLinked(identity);
      }
      await spendActorSignInCode({
        codeRowId: checked.codeRowId,
        staticCodeId: checked.staticCodeId,
        transaction,
      });
      return linkIdentityInTransaction({
        projectId: args.projectId,
        actorRowId: actor.id as number,
        identity,
        source: args.source,
        transaction,
      });
    }
  );
  return { identity: mapActorIdentity(linked.row), created: linked.created };
};
