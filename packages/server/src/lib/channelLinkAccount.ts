import { db } from '../db';
import type { Transaction } from './dbTransaction';

/**
 * How a link question names an account to whoever sent its code: enough for
 * its owner to know it, and no more, since a stranger may have been sent the
 * code. The name is what its holder chose, so nothing in it reads as our text.
 */

const NAME_LIMIT = 40;
const HIDDEN = '•••';

/** A phone, a document or a provider's id: seven digits or more. */
const LONG_NUMBER = /\+?\d(?:[\s().-]*\d){6,}/gu;
const EMAIL = /([^\s@:<>"]+)@([^\s@:<>"]+\.[^\s@:<>"]+)/u;

const maskedEmail = (email: RegExpMatchArray): string => {
  const [first] = [...email[1]];
  const domain = email[2].replace(/[^\p{L}\p{N}.-]/gu, '');
  return `${first.replace(/[^\p{L}\p{N}]/u, '')}${HIDDEN}@${domain}`;
};

const shortened = (name: string): string => {
  const characters = [...name];
  if (characters.length <= NAME_LIMIT) return name;
  return `${characters.slice(0, NAME_LIMIT - 1).join('')}…`;
};

/** One line of letters, marks and numbers: no link, markup or control character. */
const plainName = (name: string): string => {
  const plain = name
    .normalize('NFC')
    .replace(LONG_NUMBER, (number) => {
      return `${HIDDEN}${number.replace(/\D/g, '').slice(-3)}`;
    })
    .replace(/[^\p{L}\p{M}\p{N}'’•-]+/gu, ' ')
    .trim();
  return shortened(plain);
};

/** `null` for an account with nothing to be known by. */
export const accountLabel = (args: {
  name: string | null;
  identities: string[];
}): string | null => {
  const written = args.name?.match(EMAIL) ?? null;
  const named = written || !args.name ? '' : plainName(args.name);
  const emails = args.identities.flatMap((identity) => {
    const email = identity.startsWith('email:') ? identity.match(EMAIL) : null;
    return email ? [email] : [];
  });
  const email = written ?? emails.at(0);
  const parts = [
    ...(named ? [`“${named}”`] : []),
    ...(email ? [named ? `(${maskedEmail(email)})` : maskedEmail(email)] : []),
  ];
  return parts.length > 0 ? parts.join(' ') : null;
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
