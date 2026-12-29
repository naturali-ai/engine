import type { Nodes, Root } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmAutolinkLiteralFromMarkdown } from 'mdast-util-gfm-autolink-literal';
import { gfmStrikethroughFromMarkdown } from 'mdast-util-gfm-strikethrough';
import { gfmAutolinkLiteral } from 'micromark-extension-gfm-autolink-literal';
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough';

// The transform adds links with no position, on which every reader here relies.
const { enter, exit } = gfmAutolinkLiteralFromMarkdown();

/**
 * An answer's markdown as a tree. HTML, reference definitions and indented code
 * are read as the text they are written with, so none of an answer is dropped.
 */
export const parseMarkdown = (text: string): Root => {
  return fromMarkdown(text, {
    extensions: [
      gfmStrikethrough({ singleTilde: false }),
      gfmAutolinkLiteral(),
      {
        disable: {
          null: ['codeIndented', 'definition', 'htmlFlow', 'htmlText'],
        },
      },
    ],
    mdastExtensions: [gfmStrikethroughFromMarkdown(), { enter, exit }],
  });
};

/** Where a node is written in its source. */
export const spanOf = (node: Nodes): { start: number; end: number } => {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) {
    throw new Error(`a parsed '${node.type}' has no position`);
  }
  return { start, end };
};

export type MarkdownLeaf = { type: Nodes['type']; start: number; end: number };

/** The nodes that hold what is read, in the order they are written. */
export const leavesOf = (node: Nodes): MarkdownLeaf[] => {
  if ('children' in node) return node.children.flatMap(leavesOf);
  return [{ type: node.type, ...spanOf(node) }];
};

/** The text written so that markdown reads it as it is. */
export const escapeMarkdown = (text: string): string => {
  return text.replaceAll(/[\\`*_~[\]<>&]/g, String.raw`\$&`);
};
