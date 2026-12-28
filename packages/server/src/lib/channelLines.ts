import type { db } from '../db';

/**
 * What a contact reads when no answer comes: it says nothing of why, because
 * the reason is the channel owner's and the contact is the owner's customer.
 */
const NEUTRAL_LINE = {
  en: 'This assistant can’t reply right now. Please try again later.',
  pt: 'Este assistente não pode responder agora. Tente novamente mais tarde.',
  es: 'Este asistente no puede responder ahora. Inténtalo de nuevo más tarde.',
} as const;

/** What a contact reads after sending media the project cannot read. */
const UNREADABLE_LINE = {
  en: 'I can’t listen to audio or open images and files yet. Could you send it as text?',
  pt: 'Ainda não consigo ouvir áudios nem abrir imagens e arquivos. Pode me mandar em texto?',
  es: 'Todavía no puedo escuchar audios ni abrir imágenes o archivos. ¿Puedes enviarlo en texto?',
} as const;

/** The action's `language` is a BCP 47 tag; anything but pt and es reads English. */
export const inLanguage = (args: {
  line: Record<'en' | 'pt' | 'es', string>;
  language: string | null;
}): string => {
  const primary = args.language?.toLowerCase().split('-')[0];
  return primary === 'pt' || primary === 'es'
    ? args.line[primary]
    : args.line.en;
};

export const unreadableLine = (language: string | null): string => {
  return inLanguage({ line: UNREADABLE_LINE, language });
};

/** The line of a turn a limit or a pause refused, whatever the channel says of errors. */
export const neutralLine = (language: string | null): string => {
  return inLanguage({ line: NEUTRAL_LINE, language });
};

/** The line of a turn that failed: the channel's own, else the neutral one. */
export const errorLine = (args: {
  channel: Pick<InstanceType<(typeof db)['Channel']>, 'onErrorText'>;
  language: string | null;
}): string => {
  return args.channel.onErrorText ?? neutralLine(args.language);
};
