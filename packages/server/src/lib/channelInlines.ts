import type { Nodes, PhrasingContent } from 'mdast';

import { spanOf } from './channelMarkdown';
import {
  concat,
  joined,
  type MarkedText,
  unmarked,
  wrapped,
} from './channelMarkedText';
import type { MarkPair, Markup } from './channelMarkup';

/** What every writer of a node reads. */
export type WriterContext = {
  markup: Markup;
  /** The markdown the nodes were read from. */
  source: string;
};

export const literal = (args: { text: string; markup: Markup }): MarkedText => {
  const text = args.markup.escape(args.text);
  if (text === args.text) return unmarked(text);
  const atoms = [...text.matchAll(/&\w+;/g)].map((match) => {
    return { start: match.index, end: match.index + match[0].length };
  });
  return { text, spans: [], atoms };
};

/** A node of no other kind, as its source has it. */
export const verbatim = (args: {
  node: Nodes;
  context: WriterContext;
}): MarkedText[] => {
  const { markup, source } = args.context;
  const { end, start } = spanOf(args.node);
  return source
    .slice(start, end)
    .split('\n')
    .map((text) => {
      return literal({ text, markup });
    });
};

const isInsideWord = (args: { node: Nodes; source: string }): boolean => {
  const { end, start } = spanOf(args.node);
  return [args.source[start - 1], args.source[end]].some((character) => {
    return /[\p{L}\p{N}]/u.test(character ?? '');
  });
};

const linkLine = (args: {
  url: string;
  label: MarkedText;
  markup: Markup;
}): MarkedText => {
  const { markup, url } = args;
  const shown = literal({ text: url, markup });
  const label = args.label.text ? args.label : shown;
  // An address written alone, which the provider links by itself.
  const isAddress = ['', 'http://', 'mailto:'].some((scheme) => {
    return shown.text === `${scheme}${label.text}`;
  });
  const [open, close] = isAddress ? ['', ''] : markup.link(url);
  const piece = concat([unmarked(open), label, unmarked(close)]);
  return { ...piece, atoms: [{ start: 0, end: piece.text.length }] };
};

type Inlines = (args: {
  children: readonly PhrasingContent[];
  /** The pairs around them, which no pair repeats inside. */
  within: readonly MarkPair[];
}) => MarkedText[];

/** Marks each line by itself: a provider reads no mark across two. */
const markedLines = (args: {
  node: Nodes;
  pair: MarkPair | null;
  children: readonly PhrasingContent[];
  within: readonly MarkPair[];
  context: WriterContext;
  inlines: Inlines;
}): MarkedText[] => {
  const { children, context, inlines, node, pair, within } = args;
  const { markup, source } = context;
  const isText =
    pair === null ||
    within.includes(pair) ||
    (markup.marksWholeWords && isInsideWord({ node, source }));
  if (isText) return inlines({ children, within });
  return inlines({ children, within: [...within, pair] }).map((piece) => {
    return wrapped({ piece, pair });
  });
};

const inlineLines = (args: {
  node: PhrasingContent;
  within: readonly MarkPair[];
  context: WriterContext;
  inlines: Inlines;
}): MarkedText[] => {
  const { context, inlines, node, within } = args;
  const { markup } = context;
  switch (node.type) {
    case 'strong':
    case 'emphasis':
    case 'delete': {
      const { children } = node;
      const pair = markup[node.type];
      return markedLines({ node, pair, children, within, context, inlines });
    }
    case 'inlineCode': {
      const piece = literal({ text: node.value, markup });
      return [wrapped({ piece, pair: markup.inlineCode })];
    }
    case 'break':
      return [unmarked(''), unmarked('')];
    case 'link': {
      const pieces = inlines({ children: node.children, within });
      const label = joined({ pieces, separator: ' ' });
      return [linkLine({ url: node.url, label, markup })];
    }
    case 'image': {
      const label = literal({ text: node.alt ?? '', markup });
      return [linkLine({ url: node.url, label, markup })];
    }
    case 'text':
      return node.value.split('\n').map((text) => {
        return literal({ text, markup });
      });
    default:
      return verbatim({ node, context });
  }
};

const inlinesIn = (context: WriterContext): Inlines => {
  const inlines: Inlines = ({ children, within }) => {
    const lines: MarkedText[][] = [[]];
    for (const node of children) {
      const [first, ...rest] = inlineLines({ node, within, context, inlines });
      lines.at(-1)?.push(first);
      for (const line of rest) lines.push([line]);
    }
    return lines.map(concat);
  };
  return inlines;
};

/** The lines of a block that holds text, between `pair` where it has one. */
export const textLines = (args: {
  node: Extract<Nodes, { type: 'paragraph' | 'heading' }>;
  pair: MarkPair | null;
  context: WriterContext;
}): MarkedText[] => {
  const { context, node, pair } = args;
  const { children } = node;
  const inlines = inlinesIn(context);
  return markedLines({ node, pair, children, within: [], context, inlines });
};
