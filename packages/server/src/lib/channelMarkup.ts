import type { ChannelFormatting } from './channelDefinition';

export type MarkPair = readonly [open: string, close: string];

/** How a provider writes what an answer's markdown says; `null` for no mark. */
export type Markup = {
  strong: MarkPair | null;
  emphasis: MarkPair | null;
  delete: MarkPair | null;
  inlineCode: MarkPair | null;
  code: MarkPair | null;
  link: (url: string) => MarkPair;
  escape: (text: string) => string;
  /** Whether the provider reads a mark beside a letter as text. */
  marksWholeWords: boolean;
};

const escapeEntities = (text: string): string => {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
};

const asWritten = (text: string): string => {
  return text;
};

const urlAfterLabel = (url: string): MarkPair => {
  return ['', ` (${url})`];
};

const WHOLE_WORD_MARKS = {
  strong: ['*', '*'],
  emphasis: ['_', '_'],
  delete: ['~', '~'],
  inlineCode: ['`', '`'],
  code: ['```\n', '\n```'],
  marksWholeWords: true,
} as const;

/** One entry per formatting; `source` sends an answer in its own markdown. */
export const MARKUPS: Record<ChannelFormatting, Markup | 'source'> = {
  markdown: 'source',
  whatsapp_markup: {
    ...WHOLE_WORD_MARKS,
    link: urlAfterLabel,
    escape: asWritten,
  },
  mrkdwn: {
    ...WHOLE_WORD_MARKS,
    link: (url) => {
      return [`<${escapeEntities(url)}|`, '>'];
    },
    escape: escapeEntities,
  },
  html: {
    strong: ['<b>', '</b>'],
    emphasis: ['<i>', '</i>'],
    delete: ['<s>', '</s>'],
    inlineCode: ['<code>', '</code>'],
    code: ['<pre>', '</pre>'],
    link: (url) => {
      const href = escapeEntities(url).replaceAll('"', '&quot;');
      return [`<a href="${href}">`, '</a>'];
    },
    escape: escapeEntities,
    marksWholeWords: false,
  },
  plain: {
    strong: null,
    emphasis: null,
    delete: null,
    inlineCode: null,
    code: null,
    link: urlAfterLabel,
    escape: asWritten,
    marksWholeWords: false,
  },
};
