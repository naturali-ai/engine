import type { List, Nodes, Parents } from 'mdast';

import {
  literal,
  textLines,
  verbatim,
  type WriterContext,
} from './channelInlines';
import { spanOf } from './channelMarkdown';
import {
  concat,
  type MarkedText,
  unmarked,
  wrapped,
} from './channelMarkedText';

type Blocks = (parent: Parents) => MarkedText[];

const prefixed = (args: {
  lines: readonly MarkedText[];
  first: string;
  rest: string;
}): MarkedText[] => {
  return args.lines.map((line, index) => {
    const prefix = index === 0 ? args.first : args.rest;
    if (!line.text) return unmarked(prefix.trimEnd());
    return concat([unmarked(prefix), line]);
  });
};

/** Blocks one under the other, a blank line only where the source has one. */
const stacked = (args: {
  written: ReadonlyArray<{ node: Nodes; lines: MarkedText[] }>;
  source: string;
}): MarkedText[] => {
  const { source, written } = args;
  return written.flatMap(({ lines, node }, index) => {
    if (index === 0) return lines;
    const before = spanOf(written[index - 1].node);
    const gap = source.slice(before.end, spanOf(node).start);
    const isApart = gap.split('\n').length > 2;
    return isApart ? [unmarked(''), ...lines] : lines;
  });
};

const listLines = (args: {
  list: List;
  source: string;
  blocks: Blocks;
}): MarkedText[] => {
  const { blocks, list, source } = args;
  const written = list.children.map((node, index) => {
    const first = list.ordered ? `${(list.start ?? 1) + index}. ` : '- ';
    const rest = ' '.repeat(first.length);
    const lines = node.children.length > 0 ? blocks(node) : [unmarked('')];
    return { node, lines: prefixed({ lines, first, rest }) };
  });
  return stacked({ written, source });
};

const blockLines = (args: {
  node: Nodes;
  context: WriterContext;
  blocks: Blocks;
}): MarkedText[] => {
  const { blocks, context, node } = args;
  const { markup, source } = context;
  switch (node.type) {
    case 'paragraph':
      return textLines({ node, pair: null, context });
    case 'heading':
      return textLines({ node, pair: markup.strong, context });
    case 'code': {
      const piece = literal({ text: node.value, markup });
      return [wrapped({ piece, pair: markup.code, preformatted: true })];
    }
    case 'blockquote':
      return prefixed({ lines: blocks(node), first: '> ', rest: '> ' });
    case 'list':
      return listLines({ list: node, source, blocks });
    default:
      return verbatim({ node, context });
  }
};

/** The lines of a tree as the context's markup writes them. */
export const linesOf = (args: {
  tree: Parents;
  context: WriterContext;
}): MarkedText[] => {
  const { context } = args;
  const blocks: Blocks = (parent) => {
    const written = parent.children.map((node) => {
      return { node, lines: blockLines({ node, context, blocks }) };
    });
    return stacked({ written, source: context.source });
  };
  return blocks(args.tree);
};
