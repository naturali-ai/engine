import { type Line, writeLine } from './channelLinkLines';

/** What the chat reads while an address is unlinked from its account. */
const LINES = {
  question: {
    en: 'Unlink this contact from {account}? This covers every chat this contact has with this business. What was said in those chats is deleted. Everything saved in that account stays in it, including any cases, memories and connections that came from these chats, and you will not see it here anymore. Your next message starts as a new contact.\n\nReply YES within 10 minutes to unlink it. Any other answer unlinks nothing.',
    pt: 'Desvincular este contato de {account}? Isso vale para todas as conversas deste contato com esta empresa. O que foi dito nessas conversas é apagado. Tudo o que está salvo nessa conta continua nela, inclusive os casos, memórias e conexões que vieram destas conversas, e você não vai mais ver isso aqui. Sua próxima mensagem começa como a de um novo contato.\n\nResponda SIM em até 10 minutos para desvincular. Qualquer outra resposta não desvincula nada.',
    es: '¿Desvincular este contacto de {account}? Esto abarca todos los chats de este contacto con esta empresa. Lo que se dijo en esos chats se borra. Todo lo que está guardado en esa cuenta sigue en ella, incluidos los casos, memorias y conexiones que vinieron de estos chats, y ya no lo verás aquí. Tu próximo mensaje empieza como el de un contacto nuevo.\n\nResponde SÍ en 10 minutos para desvincularlo. Cualquier otra respuesta no desvincula nada.',
  },
  unlinked: {
    en: 'Done. This chat is not linked to any account. Whatever you write from now on is from a new contact.',
    pt: 'Pronto. Esta conversa não está vinculada a nenhuma conta. O que você escrever a partir de agora é de um novo contato.',
    es: 'Listo. Este chat no está vinculado a ninguna cuenta. Lo que escribas a partir de ahora es de un contacto nuevo.',
  },
  kept: {
    en: 'Nothing was unlinked. To unlink this chat, write {unlink} and then reply YES.',
    pt: 'Nada foi desvinculado. Para desvincular esta conversa, escreva {unlink} e depois responda SIM.',
    es: 'No se desvinculó nada. Para desvincular este chat, escribe {unlink} y luego responde SÍ.',
  },
  gone: {
    en: 'This chat is not linked to that account, so nothing changed.',
    pt: 'Esta conversa não está vinculada a essa conta, então nada mudou.',
    es: 'Este chat no está vinculado a esa cuenta, así que nada cambió.',
  },
} as const satisfies Record<string, Line>;

export const unlinkLine = (args: {
  line: Exclude<keyof typeof LINES, 'question'>;
  language: string | null;
}): string => {
  const { language } = args;
  return writeLine({ line: LINES[args.line], language, account: null });
};

/** The question, which names the account. */
export const unlinkQuestion = (args: {
  account: string | null;
  language: string | null;
}): string => {
  return writeLine({ ...args, line: LINES.question });
};
