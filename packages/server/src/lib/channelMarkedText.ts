import type { MarkPair } from './channelMarkup';

export type TextRange = { start: number; end: number };

/** One pair of marks in a text, and what it holds. */
export type MarkSpan = {
  /** What the pair takes, its marks included. */
  outer: TextRange;
  inner: TextRange;
  /** Written to open and close the pair again around a cut. */
  open: string;
  close: string;
  /** Holds lines whose indentation counts. */
  preformatted: boolean;
};

/** A text as a provider reads it, and where its marks are. */
export type MarkedText = {
  text: string;
  /** A pair before the ones inside it. */
  spans: readonly MarkSpan[];
  /** What is cut only when nothing else is left to cut. */
  atoms: readonly TextRange[];
};

export const unmarked = (text: string): MarkedText => {
  return { text, spans: [], atoms: [] };
};

const shifted = (args: { range: TextRange; by: number }): TextRange => {
  return { start: args.range.start + args.by, end: args.range.end + args.by };
};

export const concat = (pieces: readonly MarkedText[]): MarkedText => {
  let text = '';
  const spans: MarkSpan[] = [];
  const atoms: TextRange[] = [];
  for (const piece of pieces) {
    const by = text.length;
    for (const span of piece.spans) {
      spans.push({
        ...span,
        outer: shifted({ range: span.outer, by }),
        inner: shifted({ range: span.inner, by }),
      });
    }
    for (const range of piece.atoms) atoms.push(shifted({ range, by }));
    text += piece.text;
  }
  return { text, spans, atoms };
};

export const joined = (args: {
  pieces: readonly MarkedText[];
  separator: string;
}): MarkedText => {
  return concat(
    args.pieces.flatMap((piece, index) => {
      return index === 0 ? [piece] : [unmarked(args.separator), piece];
    })
  );
};

/** The piece between a pair of marks; as it is where either is missing. */
export const wrapped = (args: {
  piece: MarkedText;
  pair: MarkPair | null;
  preformatted?: boolean;
}): MarkedText => {
  const { pair, piece, preformatted = false } = args;
  if (!pair || !piece.text) return piece;
  const [open, close] = pair;
  const { atoms, spans, text } = concat([
    unmarked(open),
    piece,
    unmarked(close),
  ]);
  const inner = { start: open.length, end: text.length - close.length };
  const outer = { start: 0, end: text.length };
  return {
    text,
    atoms,
    spans: [{ outer, inner, open, close, preformatted }, ...spans],
  };
};
