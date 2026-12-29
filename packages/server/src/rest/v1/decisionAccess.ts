import type { Context } from 'src/Context';
import { findDecisionActorId } from 'src/lib/decisionActors';
import { decisionActionContext } from 'src/lib/decisionApprovals';
import { decisions } from 'src/lib/decisions';
import { isSelfAnswer } from 'src/lib/decisionSelfAnswer';
import { readsShowing } from 'src/lib/permissionCatalog';
import type { CanAnswerDecision } from 'src/lib/playbookCaseDecisions';

import { requireAuth } from './helpers';
import { makeItemRouteAuthorizer } from './resourceAccess';
import { servedActorAccess } from './servedActorAccess';

/**
 * `/decisions/:decision_id` authorizes against the decision's own SRN, and a
 * request serving an actor reaches only that actor's decisions.
 */
export const decisionAccess = servedActorAccess({
  access: makeItemRouteAuthorizer({
    findScope: decisions.findScope,
    resourceType: 'decision',
    shownBy: readsShowing({ module: 'deciders', noun: 'Decision' }),
    param: 'decision_id',
    label: 'Decision',
  }),
  param: 'decision_id',
  noun: 'Decision',
  belongs: async ({ id, actorId }) => {
    return (await findDecisionActorId({ id })) === actorId;
  },
});

/** What answering a decision is checked as, by the answer route and by a read. */
export const answerCheck = async (args: { id: string }) => {
  return {
    action: 'deciders:AnswerDecision',
    actionContext: await decisionActionContext(args),
  };
};

/**
 * Whether the answer route would let the caller answer a decision, asked for
 * a read that says so: nothing is audited, and the route still decides.
 */
export const callerCanAnswer = (ctx: Context): CanAnswerDecision => {
  return async (decision) => {
    requireAuth(ctx);
    const { id } = decision;
    const allowed = await decisionAccess.wouldAuthorize({
      ctx,
      params: { decision_id: id },
      ...(await answerCheck({ id })),
    });
    return (
      allowed && !(await isSelfAnswer({ authUser: ctx.authUser, decision }))
    );
  };
};
