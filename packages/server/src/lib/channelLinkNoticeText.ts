import { inLanguage } from './channelLines';
import { UNLINK_WORDS } from './channelUnlinkWord';

/** What an account's owner reads when a chat is linked to it. */

type Facts = {
  /** The kind's title, such as `WhatsApp`. */
  channel: string;
  /** The contact, masked. */
  contact: string;
  project: string;
  /** When, in UTC. */
  at: string;
};

type Letter = { subject: string; paragraphs: string[] };

const LETTERS: Record<'en' | 'pt' | 'es', (facts: Facts) => Letter> = {
  en: ({ at, channel, contact, project }) => {
    return {
      subject: `A contact on ${channel} was linked to your ${project} account`,
      paragraphs: [
        `The contact ${contact} on ${channel} was linked to your ${project} account on ${at} (UTC).`,
        'Whoever writes from that contact sees the cases of your account, and whoever uses your account reads what is written there.',
        `If this was you, there is nothing to do. To undo it later, send only the word ${UNLINK_WORDS.en} in a direct message from that contact.`,
        `If it was not you, unlink it now: open the app where you use this account, find this contact among the linked ones and unlink it. If you do not find it, ask ${project} to unlink it.`,
        'Linking a contact takes a code that only your signed-in account gets. Never send yours to anyone.',
      ],
    };
  },
  pt: ({ at, channel, contact, project }) => {
    return {
      subject: `Um contato no ${channel} foi vinculado à sua conta em ${project}`,
      paragraphs: [
        `O contato ${contact} no ${channel} foi vinculado à sua conta em ${project} em ${at} (UTC).`,
        'Quem escreve por esse contato vê os casos da sua conta, e quem usa a sua conta lê o que for escrito ali.',
        `Se foi você, não precisa fazer nada. Para desfazer depois, envie só a palavra ${UNLINK_WORDS.pt} em uma mensagem direta por esse contato.`,
        `Se não foi você, desvincule agora: abra o app em que você usa esta conta, encontre este contato entre os vinculados e desvincule. Se não o encontrar, peça a ${project} que o desvincule.`,
        'Para vincular um contato é preciso um código que só a sua conta recebe. Nunca envie o seu a ninguém.',
      ],
    };
  },
  es: ({ at, channel, contact, project }) => {
    return {
      subject: `Se vinculó un contacto en ${channel} a tu cuenta en ${project}`,
      paragraphs: [
        `El contacto ${contact} en ${channel} se vinculó a tu cuenta en ${project} el ${at} (UTC).`,
        'Quien escribe desde ese contacto ve los casos de tu cuenta, y quien usa tu cuenta lee lo que se escribe allí.',
        `Si fuiste tú, no tienes que hacer nada. Para deshacerlo después, envía solo la palabra ${UNLINK_WORDS.es} en un mensaje directo desde ese contacto.`,
        `Si no fuiste tú, desvincúlalo ahora: abre la app en la que usas esta cuenta, busca este contacto entre los vinculados y desvincúlalo. Si no lo encuentras, pide a ${project} que lo desvincule.`,
        'Para vincular un contacto hace falta un código que solo recibe tu cuenta. Nunca envíes el tuyo a nadie.',
      ],
    };
  },
};

const inUtc = (args: { at: Date; language: string | null }): string => {
  const locale = inLanguage({
    line: { en: 'en', pt: 'pt-BR', es: 'es' },
    language: args.language,
  });
  return new Intl.DateTimeFormat(locale, {
    dateStyle: 'long',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(args.at);
};

/** A name its owner chose, on the one line a subject has. */
const oneLine = (name: string): string => {
  return name.replace(/[\s\p{C}]+/gu, ' ').trim();
};

export const linkNoticeText = (args: {
  channel: string;
  contact: string;
  project: string;
  linkedAt: Date;
  language: string | null;
}): { subject: string; text: string } => {
  const { channel, contact, language } = args;
  const { paragraphs, subject } = inLanguage({ line: LETTERS, language })({
    channel,
    contact,
    project: oneLine(args.project),
    at: inUtc({ at: args.linkedAt, language }),
  });
  return { subject, text: paragraphs.join('\n\n') };
};
