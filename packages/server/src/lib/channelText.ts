import type { MarkedText, MarkSpan } from './channelMarkedText';

/** Where a text over the limit is best cut: a paragraph, a line, then a word. */
const BREAKS = ['\n\n', '\n', ' '] as const;

const openAt = (args: { marked: MarkedText; at: number }): MarkSpan[] => {
  return args.marked.spans
    .filter(({ inner }) => {
      return inner.start < args.at && args.at < inner.end;
    })
    .sort((a, b) => {
      return a.outer.start - b.outer.start;
    });
};

const isInsideMark = (args: { marked: MarkedText; at: number }): boolean => {
  const { at, marked } = args;
  return (
    marked.atoms.some(({ end, start }) => {
      return start < at && at < end;
    }) ||
    marked.spans.some(({ inner, outer }) => {
      return (
        (outer.start < at && at <= inner.start) ||
        (inner.end <= at && at < outer.end)
      );
    })
  );
};

const opening = (spans: readonly MarkSpan[]): string => {
  return spans
    .map(({ open }) => {
      return open;
    })
    .join('');
};

const closing = (spans: readonly MarkSpan[]): string => {
  return spans
    .map(({ close }) => {
      return close;
    })
    .reverse()
    .join('');
};

/** Whether a cut falls between the halves of one character. */
const splitsCharacter = (args: { text: string; at: number }): boolean => {
  return /[\uD800-\uDBFF]/.test(args.text[args.at - 1] ?? '');
};

/** The best cut whose part is within `limit`; `null` where marks leave none. */
const bestCut = (args: {
  marked: MarkedText;
  from: number;
  limit: number;
}): number | null => {
  const { from, limit, marked } = args;
  const { text } = marked;
  const opened = opening(openAt({ marked, at: from })).length;
  const last = from + limit - opened;
  const fits = (at: number): boolean => {
    return (
      !isInsideMark({ marked, at }) &&
      at + closing(openAt({ marked, at })).length <= last
    );
  };
  // A break in the first half leaves a part too short to read well.
  const first = from + limit / 2 - opened;
  for (const separator of BREAKS) {
    let at = text.lastIndexOf(separator, last);
    while (at > from && at >= first) {
      if (fits(at)) return at;
      at = text.lastIndexOf(separator, at - 1);
    }
  }
  for (let at = last; at > from; at -= 1) {
    if (fits(at) && !splitsCharacter({ text, at })) return at;
  }
  return null;
};

/** The first character of a part cut at `at`. */
const resumeAt = (args: { marked: MarkedText; at: number }): number => {
  const { at, marked } = args;
  const inPreformatted = openAt({ marked, at }).some(({ preformatted }) => {
    return preformatted;
  });
  const skipped = inPreformatted ? /^\n?/ : /^\s*/;
  return at + (skipped.exec(marked.text.slice(at))?.[0].length ?? 0);
};

/**
 * The text in parts of at most `limit` characters, in order. A pair of marks
 * that a cut divides is closed in one part and opened again in the next.
 */
export const splitText = (args: {
  marked: MarkedText;
  limit: number;
}): string[] => {
  const { limit, marked } = args;
  const { text } = marked;
  const end = text.trimEnd().length;
  const parts: string[] = [];
  let from = text.length - text.trimStart().length;
  while (from < end) {
    const open = opening(openAt({ marked, at: from }));
    if (open.length + end - from <= limit) {
      parts.push(`${open}${text.slice(from, end)}`);
      return parts;
    }
    const cut = bestCut({ marked, from, limit });
    if (cut === null) {
      const at = from + limit;
      const hard = splitsCharacter({ text, at }) ? at - 1 : at;
      parts.push(text.slice(from, hard).trimEnd());
      from = resumeAt({ marked, at: hard });
      continue;
    }
    const close = closing(openAt({ marked, at: cut }));
    parts.push(`${open}${text.slice(from, cut).trimEnd()}${close}`);
    from = resumeAt({ marked, at: cut });
  }
  return parts;
};
