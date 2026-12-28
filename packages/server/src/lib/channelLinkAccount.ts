import { db } from '../db';
import type { Transaction } from './dbTransaction';

/**
 * How a link question names an account to whoever sent its code: enough for
 * its owner to know it, and no more, since a stranger may have been sent the
 * code. The name is what its holder chose, so nothing in it reads as our text.
 */

const LIMIT = 40;
const HIDDEN = '•••';

/** A phone, a document or a provider's id: seven digits or more. */
const LONG_NUMBER = /\+?\d(?:[\s().-]*\d){6,}/gu;
const PROVED_EMAIL = /^email:([^\s@]+)@([^\s@]+)$/u;
/** Whatever is written around an @: only a proved address is shown as one. */
const CLAIMED_ADDRESS = /\S*@\S*/gu;

/** The start of the address and the end of its domain, which tells whose it is. */
const maskedEmail = (args: { local: string; domain: string }): string => {
  const [first] = [...args.local];
  const domain = [...args.domain.replace(/[^\p{L}\p{N}.-]/gu, '')];
  const shown =
    domain.length > LIMIT ? ['…', ...domain.slice(1 - LIMIT)] : domain;
  return `${first.replace(/[^\p{L}\p{N}]/u, '')}${HIDDEN}@${shown.join('')}`;
};

const shortened = (name: string): string => {
  const characters = [...name];
  if (characters.length <= LIMIT) return name;
  return `${characters.slice(0, LIMIT - 1).join('')}…`;
};

/**
 * One line of letters, marks and numbers: no address, link, markup or control
 * character. Compatibility forms are folded first, so none passes for another.
 */
const plainName = (name: string): string => {
  const plain = name
    .normalize('NFKC')
    .replace(CLAIMED_ADDRESS, ' ')
    .replace(LONG_NUMBER, (number) => {
      return `${HIDDEN}${number.replace(/\D/g, '').slice(-3)}`;
    })
    .replace(/[^\p{L}\p{M}\p{N}'’•-]+/gu, ' ')
    .trim();
  return shortened(plain);
};

/**
 * `null` for an account with nothing to be known by. An address comes only
 * from an identity the account proved; the name is always quoted.
 */
export const accountLabel = (args: {
  name: string | null;
  identities: string[];
}): string | null => {
  const named = plainName(args.name ?? '');
  const [email] = args.identities.flatMap((identity) => {
    const [, local, domain] = identity.match(PROVED_EMAIL) ?? [];
    return local && domain ? [maskedEmail({ local, domain })] : [];
  });
  if (!named) return email ?? null;
  return email ? `“${named}” (${email})` : `“${named}”`;
};

/** The label of a stored actor; `null` also when it was deleted. */
export const accountLabelOf = async (args: {
  actorDbId: number;
  transaction?: Transaction;
}): Promise<string | null> => {
  const { transaction } = args;
  const actor = await db.Actor.findByPk(args.actorDbId, {
    attributes: ['name'],
    transaction,
  });
  const identities = await db.ActorIdentity.findAll({
    where: { actorId: args.actorDbId },
    attributes: ['identity'],
    order: [['id', 'ASC']],
    transaction,
  });
  return accountLabel({
    name: actor?.name ?? null,
    identities: identities.map(({ identity }) => {
      return identity;
    }),
  });
};
