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
  refused: {
    en: 'This chat could not be linked with its cases, so nothing changed. In the app, try again or turn off the option to bring the cases.',
    pt: 'Não foi possível vincular esta conversa levando os casos dela, então nada mudou. No app, tente de novo ou desmarque a opção de trazer os casos.',
    es: 'No se pudo vincular este chat llevando sus casos, así que nada cambió. En la app, inténtalo de nuevo o desmarca la opción de traer los casos.',
  },
} as const satisfies Record<string, Line>;

const UNNAMED: Line = {
  en: 'an account with no name',
  pt: 'uma conta sem nome',
  es: 'una cuenta sin nombre',
};

/** What a yes does to what the chat holds, in the question. */
const OUTCOMES = {
  bring: {
    en: 'The cases and what was saved about you here go to that account, and this cannot be undone. What was said in the chats so far is deleted.',
    pt: 'Os casos e o que foi salvo sobre você aqui vão para essa conta, e isso não dá para desfazer. O que foi dito nas conversas até agora é apagado.',
    es: 'Los casos y lo que se guardó sobre ti aquí pasan a esa cuenta, y esto no se puede deshacer. Lo que se dijo en los chats hasta ahora se borra.',
  },
  erase: {
    en: 'The cases, what was saved about you here and what was said in the chats so far are deleted.',
    pt: 'Os casos, o que foi salvo sobre você aqui e o que foi dito nas conversas até agora são apagados.',
    es: 'Los casos, lo que se guardó sobre ti aquí y lo que se dijo en los chats hasta ahora se borran.',
  },
  /** For a chat with no case and nothing saved. */
  none: {
    en: 'What was said in the chats so far is deleted.',
    pt: 'O que foi dito nas conversas até agora é apagado.',
    es: 'Lo que se dijo en los chats hasta ahora se borra.',
  },
} as const satisfies Record<string, Line>;

/** Added for a chat with accounts connected, whichever outcome it has. */
const DISCONNECTS: Line = {
  en: 'The accounts of other services you connected here are disconnected.',
  pt: 'As contas de outros serviços que você conectou aqui são desconectadas.',
  es: 'Las cuentas de otros servicios que conectaste aquí se desconectan.',
};

const QUESTION: Line = {
  en: 'Link this contact to {account}?\n\nWhoever uses that account will read what you write, in every chat this contact has with this business, and you will see its cases. {outcome}\n\nReply YES within 10 minutes to link it. Any other answer changes nothing. If you did not ask for this in the app, do not reply YES.',
  pt: 'Vincular este contato a {account}?\n\nQuem usa essa conta vai ler o que você escrever, em todas as conversas deste contato com esta empresa, e você vai ver os casos dela. {outcome}\n\nResponda SIM em até 10 minutos para vincular. Qualquer outra resposta não muda nada. Se você não pediu isto no app, não responda SIM.',
  es: '¿Vincular este contacto a {account}?\n\nQuien use esa cuenta leerá lo que escribas, en todos los chats de este contacto con esta empresa, y tú verás sus casos. {outcome}\n\nResponde SÍ en 10 minutos para vincularlo. Cualquier otra respuesta no cambia nada. Si no pediste esto en la app, no respondas SÍ.',
};

const ACCOUNT_LINES = {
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

type Named = { account: string | null; language: string | null };

/** A line that names the account. */
export const accountLine = (
  args: Named & {
    line: keyof typeof ACCOUNT_LINES;
  }
): string => {
  return writeLine({ ...args, line: ACCOUNT_LINES[args.line] });
};

/** The one question of a link: what a yes shares, moves and erases. */
export const questionLine = (
  args: Named & { outcome: keyof typeof OUTCOMES; disconnects: boolean }
): string => {
  const said = [
    OUTCOMES[args.outcome],
    ...(args.disconnects ? [DISCONNECTS] : []),
  ];
  const questionIn = (language: keyof Line): string => {
    const outcome = said.map((line) => {
      return line[language];
    });
    return QUESTION[language].replace('{outcome}', outcome.join(' '));
  };
  const line = {
    en: questionIn('en'),
    pt: questionIn('pt'),
    es: questionIn('es'),
  };
  return writeLine({ ...args, line });
};
