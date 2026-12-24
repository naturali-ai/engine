import type { Observation, Sender } from '@naturali/control';

import type { AuthUser } from '../Context';
import { db } from '../db';
import { actsForOf } from './actsFor';

type Named = { type: string; id: string };
type Identified = Observation['observer'];

/**
 * Who a trusted issuer may say is acting, and what each one is. Another type
 * is nobody it answers for, and the token stays its key's.
 */
const VOUCHED_KINDS: ReadonlyMap<string, Identified['kind']> = new Map([
  ['user', 'human'],
  ['oauth_grant', 'agent'],
  ['api_key', 'agent'],
  ['service', 'service'],
]);

/** The owner of each key, or its service, by the id of the key. */
const holdersOf = async (keyIds: string[]): Promise<Map<string, Named>> => {
  if (keyIds.length === 0) return new Map();
  const keys = await db.ApiKey.findAll({
    where: { publicId: keyIds },
    include: [{ model: db.User, as: 'user', attributes: ['publicId'] }],
  });
  return new Map(
    keys.map(({ publicId, service, user }) => {
      return [
        publicId,
        service
          ? { type: 'service', id: service }
          : { type: 'user', id: user.publicId },
      ];
    })
  );
};

/**
 * Who is behind each principal, in order: the same text for two credentials of
 * one person. The operator names a service, so it must not pass for an id.
 */
export const identitiesOf = async (principals: Named[]): Promise<string[]> => {
  const holders = await holdersOf(
    principals.flatMap(({ type, id }) => {
      return type === 'api_key' ? [id] : [];
    })
  );
  return principals.map((principal) => {
    const isKey = principal.type === 'api_key';
    const { type, id } = (isKey && holders.get(principal.id)) || principal;
    return type === 'service' ? `service:${id}` : id;
  });
};

/**
 * Whom the operator lets the credential name, or null for who owns it. Work a
 * key started, or a tool server answering an agent, is that agent's.
 */
const namedBy = async (authUser: AuthUser): Promise<Named | null> => {
  const { principal } = authUser.terms;
  const isWork = authUser.work !== undefined || !!authUser.onBehalfOf;
  if (principal.type !== 'api_key' || isWork) return null;
  const key = await db.ApiKey.findOne({
    where: { publicId: principal.id },
    attributes: ['service', 'trustedIssuer'],
  });
  if (authUser.iamToken) {
    return (key?.trustedIssuer && authUser.iamToken.principal) || null;
  }
  return key?.service ? { type: 'service', id: key.service } : null;
};

const vouchedBy = async (authUser: AuthUser): Promise<Identified | null> => {
  const named = await namedBy(authUser);
  const kind = named && VOUCHED_KINDS.get(named.type);
  if (!named || !kind) return null;
  const { type, id } = named;
  const [identity] = await identitiesOf([named]);
  return { type, id, kind, identity };
};

/**
 * The caller as a supervision reads it: the credential, and beside it who that
 * is whichever credential they use, which is the owner of a key.
 */
export const identifiedPrincipal = async (
  authUser: AuthUser
): Promise<Identified> => {
  const vouched = await vouchedBy(authUser);
  if (vouched) return vouched;
  const { type, id } = authUser.terms.principal;
  return {
    type,
    id,
    kind: authUser.principalKind,
    identity: authUser.publicId ?? id,
  };
};

export const senderOf = async (authUser: AuthUser): Promise<Sender> => {
  return {
    ...(await identifiedPrincipal(authUser)),
    acts_for: actsForOf(authUser),
  };
};
