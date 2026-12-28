import { inLanguage } from './channelLines';
import { UNLINK_WORDS } from './channelUnlinkWord';

/** What the chat reads while an address is linked to an account. */

export type Line = Record<'en' | 'pt' | 'es', string>;

const LINES = {
  invalid: {
    en: 'This code does not work: it is wrong, used or expired. Ask the app for a new one and send it here.',
    pt: 'Este código não funciona: está errado, já foi usado ou expirou. Peça outro no app e envie aqui.',
    es: 'Este código no funciona: es incorrecto, ya se usó o caducó. Pide otro en la app y envíalo aquí.',
  },
  limited: {
    en: 'Too many codes that do not work were sent from here. Try again in an hour.',
    pt: 'Foram enviados daqui códigos demais que não funcionam. Tente de novo em uma hora.',
    es: 'Se enviaron desde aquí demasiados códigos que no funcionan. Inténtalo de nuevo en una hora.',
  },
  exposed: {
    en: 'This code was sent where other people can read it, so it no longer works. Ask the app for a new one and send it in a direct message.',
    pt: 'Este código foi enviado onde outras pessoas podem ler, então não funciona mais. Peça outro no app e envie em uma mensagem direta.',
    es: 'Este código se envió donde otras personas pueden leerlo, así que ya no funciona. Pide otro en la app y envíalo en un mensaje directo.',
  },
  held: {
    en: 'This chat is already linked to another account, so nothing changed. To unlink it, write {unlink} here. Then ask the app for a new code.',
    pt: 'Esta conversa já está vinculada a outra conta, então nada mudou. Para desvincular, escreva {unlink} aqui. Depois peça um novo código no app.',
    es: 'Este chat ya está vinculado a otra cuenta, así que nada cambió. Para desvincularlo, escribe {unlink} aquí. Luego pide un código nuevo en la app.',
  },
  declined: {
    en: 'Nothing was linked. To link this chat, ask the app for a new code.',
    pt: 'Nada foi vinculado. Para vincular esta conversa, peça um novo código no app.',
    es: 'No se vinculó nada. Para vincular este chat, pide un código nuevo en la app.',
  },
} as const satisfies Record<string, Line>;

const UNNAMED: Line = {
  en: 'an account with no name',
  pt: 'uma conta sem nome',
  es: 'una cuenta sin nombre',
};

const ACCOUNT_LINES = {
  question: {
    en: 'Link this contact to {account}? This covers every chat this contact has with this business: whoever uses that account will read what you write, and you will see its cases. What was said in those chats so far, and everything saved for you in them, such as cases, memories and connections, is deleted.\n\nReply YES within 10 minutes to link it. Any other answer links nothing. If you did not ask for this in the app, do not reply YES.',
    pt: 'Vincular este contato a {account}? Isso vale para todas as conversas deste contato com esta empresa: quem usa essa conta vai ler o que você escrever, e você vai ver os casos dela. O que foi dito nessas conversas até agora, e tudo o que foi salvo para você nelas, como casos, memórias e conexões, é apagado.\n\nResponda SIM em até 10 minutos para vincular. Qualquer outra resposta não vincula nada. Se você não pediu isto no app, não responda SIM.',
    es: '¿Vincular este contacto a {account}? Esto abarca todos los chats de este contacto con esta empresa: quien use esa cuenta leerá lo que escribas, y tú verás sus casos. Lo que se dijo en esos chats hasta ahora, y todo lo que se guardó para ti en ellos, como casos, memorias y conexiones, se borra.\n\nResponde SÍ en 10 minutos para vincularlo. Cualquier otra respuesta no vincula nada. Si no pediste esto en la app, no respondas SÍ.',
  },
  linked: {
    en: 'Done. This chat is linked to {account}. To unlink it, write {unlink} here.',
    pt: 'Pronto. Esta conversa está vinculada a {account}. Para desvincular, escreva {unlink} aqui.',
    es: 'Listo. Este chat está vinculado a {account}. Para desvincularlo, escribe {unlink} aquí.',
  },
  already: {
    en: 'This chat is already linked to {account}. To unlink it, write {unlink} here.',
    pt: 'Esta conversa já está vinculada a {account}. Para desvincular, escreva {unlink} aqui.',
    es: 'Este chat ya está vinculado a {account}. Para desvincularlo, escribe {unlink} aquí.',
  },
} as const satisfies Record<string, Line>;

/**
 * A line as the chat reads it, with the word that unlinks where it says how,
 * and the account by its {@link accountLabel}.
 */
export const writeLine = (args: {
  line: Line;
  language: string | null;
  /** `null` for a line that names none, or an account with no name. */
  account: string | null;
}): string => {
  const { language } = args;
  const account = args.account ?? inLanguage({ line: UNNAMED, language });
  return inLanguage({ line: args.line, language })
    .split('{unlink}')
    .join(inLanguage({ line: UNLINK_WORDS, language }))
    .split('{account}')
    .join(account);
};

export const linkLine = (args: {
  line: keyof typeof LINES;
  language: string | null;
}): string => {
  const { language } = args;
  return writeLine({ line: LINES[args.line], language, account: null });
};

/** A line that names the account. */
export const accountLine = (args: {
  line: keyof typeof ACCOUNT_LINES;
  account: string | null;
  language: string | null;
}): string => {
  return writeLine({ ...args, line: ACCOUNT_LINES[args.line] });
};
