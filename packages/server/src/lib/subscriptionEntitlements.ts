import createDebug from 'debug';

import { DomainError } from '../errors';
import { resolveNamedSubject } from './namedSubject';
import { subscriptionTermsOf } from './subscriptionState';

const log = createDebug('naturali-engine:subscriptions');

const NO_ENTITLEMENTS = {
  features: [],
  plan_id: null,
  plan_state: null,
  subscription_id: null,
  valid_until: null,
};

/** The features of the plan state the named subscriber is under now. */
export const readEntitlements = async (args: {
  projectId: number;
  actorId?: string;
  actorGroupId?: string;
}) => {
  const { actorId, actorGroupId } = args;
  log('readEntitlements: actor=%s group=%s', actorId, actorGroupId);
  if (actorId === undefined && actorGroupId === undefined) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'actor_id or actor_group_id names the subscriber: at least one of them.',
      { field: 'actor_id' }
    );
  }
  const subject = await resolveNamedSubject(args);
  const terms = await subscriptionTermsOf({
    parties: {
      actorId: subject.actor?.publicId ?? null,
      actorGroupId: subject.actorGroupPublicId,
    },
    now: new Date(),
  });
  if (!terms) return NO_ENTITLEMENTS;
  return {
    features: terms.features,
    plan_id: terms.planPublicId,
    plan_state: terms.planState,
    subscription_id: terms.publicId,
    valid_until: terms.changesAt,
  };
};
