import { DomainError } from '../errors';
import { isHttpUrl } from './httpUrl';

export const invalidField = (field: string, message: string) => {
  return new DomainError('VALIDATION_FAILED', message, { field });
};

const assertLinkShape = (args: { actorId?: string; signIn: boolean }) => {
  if (args.signIn) {
    throw invalidField(
      'link',
      'A sign-in finds its actor by the identity; send link or sign_in, not both.'
    );
  }
  if (args.actorId === undefined) {
    throw invalidField(
      'actor_id',
      'A link needs actor_id: the actor the provider identity is linked to.'
    );
  }
};

const assertSignInShape = (args: {
  actorId?: string;
  signIn: boolean;
  createActor?: boolean;
  returnUrl?: string;
}) => {
  if (!args.signIn) {
    if (args.createActor !== undefined) {
      throw invalidField(
        'create_actor',
        'create_actor applies to a sign-in only; send it with sign_in: true.'
      );
    }
    return;
  }
  if (args.actorId !== undefined) {
    throw invalidField(
      'actor_id',
      'A sign-in finds or creates its actor; send actor_id or sign_in, not both.'
    );
  }
  if (args.returnUrl === undefined) {
    throw invalidField(
      'return_url',
      'A sign-in needs return_url: the callback hands the app its sign_in_code there.'
    );
  }
};

/**
 * What a start names: an actor to connect, and with `link` the provider
 * identity to link to it, or a sign-in that finds or creates the actor at the
 * callback, which needs a `return_url` to hand the app its code. A sign-in
 * and a link need a client declaring `identity`.
 */
export const assertStartShape = (args: {
  actorId?: string;
  signIn: boolean;
  link: boolean;
  createActor?: boolean;
  returnUrl?: string;
}) => {
  if (args.returnUrl !== undefined && !isHttpUrl(args.returnUrl)) {
    throw invalidField('return_url', 'return_url must be an http(s) URL.');
  }
  if (args.link) assertLinkShape(args);
  assertSignInShape(args);
  if (!args.signIn && args.actorId === undefined) {
    throw invalidField(
      'actor_id',
      'actor_id is required unless sign_in is true.'
    );
  }
};
