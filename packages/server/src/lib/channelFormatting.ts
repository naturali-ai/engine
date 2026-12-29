import type { Code, Nodes } from 'mdast';

import { linesOf } from './channelBlocks';
import type { ChannelFormatting } from './channelDefinition';
import { parseMarkdown, spanOf } from './channelMarkdown';
import {
  joined,
  type MarkedText,
  type MarkSpan,
  type TextRange,
} from './channelMarkedText';
import { MARKUPS } from './channelMarkup';
import { splitText } from './channelText';

const spanBetween = (args: {
  node: Nodes;
  open: string;
  close: string;
}): MarkSpan => {
  const { close, node, open } = args;
  const outer = spanOf(node);
  const inner = {
    start: outer.start + open.length,
    end: outer.end - close.length,
  };
  return { outer, inner, open, close, preformatted: node.type === 'code' };
};

const fenceSpan = (args: { node: Code; written: string }): MarkSpan => {
  const { node, written } = args;
  const open = /^.*\n?/.exec(written)?.[0] ?? '';
  const fence = /^(?:`+|~+)/.exec(written)?.[0] ?? '';
  // Absent where the answer ends inside the block.
  const close =
    /(?:^|\n)[ \t>]*(?:`{3,}|~{3,})[ \t]*$/.exec(
      written.slice(open.length)
    )?.[0] ?? '';
  return { ...spanBetween({ node, open, close }), close: `\n${fence}` };
};

/** The marks of a text sent as it is written. */
const sourceSpans = (args: { node: Nodes; source: string }): MarkSpan[] => {
  const { node, source } = args;
  const { end, start } = spanOf(node);
  const written = source.slice(start, end);
  if (node.type === 'code') return [fenceSpan({ node, written })];
  const nested =
    'children' in node
      ? node.children.flatMap((child) => {
          return sourceSpans({ node: child, source });
        })
      : [];
  const mark = {
    strong: /^../,
    delete: /^../,
    emphasis: /^./,
    inlineCode: /^`+/,
  };
  if (!(node.type in mark)) return nested;
  const pair = mark[node.type as keyof typeof mark].exec(written)?.[0] ?? '';
  return [spanBetween({ node, open: pair, close: pair }), ...nested];
};

const sourceAtoms = (node: Nodes): TextRange[] => {
  if (node.type === 'link' || node.type === 'image') return [spanOf(node)];
  return 'children' in node ? node.children.flatMap(sourceAtoms) : [];
};

const markedText = (args: {
  text: string;
  formatting: ChannelFormatting;
}): MarkedText => {
  const { text } = args;
  const markup = MARKUPS[args.formatting];
  const tree = parseMarkdown(text);
  if (markup === 'source') {
    const spans = sourceSpans({ node: tree, source: text });
    return { text, spans, atoms: sourceAtoms(tree) };
  }
  const pieces = linesOf({ tree, context: { markup, source: text } });
  return joined({ pieces, separator: '\n' });
};

/** The answer's markdown as the provider reads it, in parts it takes. */
export const formatAnswer = (args: {
  text: string;
  formatting: ChannelFormatting;
  limit: number;
}): string[] => {
  return splitText({ marked: markedText(args), limit: args.limit });
};
