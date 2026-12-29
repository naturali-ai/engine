import type { AnswerCitation } from './channelDefinition';
import { escapeMarkdown, leavesOf, parseMarkdown } from './channelMarkdown';

const SUPERSCRIPT_DIGITS = '⁰¹²³⁴⁵⁶⁷⁸⁹';

const superscript = (n: number): string => {
  return [...String(n)]
    .map((digit) => {
      return SUPERSCRIPT_DIGITS[Number(digit)];
    })
    .join('');
};

const noteOf = (citation: AnswerCitation): string => {
  const { page, pageEnd } = citation;
  const name = escapeMarkdown(citation.sourceName);
  if (page === null) return name;
  return pageEnd !== null && pageEnd !== page
    ? `${name}, pp. ${page}–${pageEnd}`
    : `${name}, p. ${page}`;
};

const markerOf = (numbers: readonly number[]): string => {
  return numbers.map(superscript).join('˒');
};

/**
 * Where the marker of a span that ends at `end` goes: after the last text it
 * covers, inside the marks that close there, since `**` followed by a digit
 * closes nothing.
 */
const markerPlaces = (
  text: string
): ((end: number) => { at: number; ownLine: boolean }) => {
  const leaves = leavesOf(parseMarkdown(text));
  return (end) => {
    const leaf = leaves.findLast(({ start }) => {
      return start < end;
    });
    if (!leaf) return { at: end, ownLine: false };
    if (leaf.type !== 'text') {
      return { at: leaf.end, ownLine: leaf.type === 'code' };
    }
    return { at: Math.min(leaf.end, end), ownLine: false };
  };
};

/**
 * The markdown with a superscript number after each cited span and the notes at
 * its end (`¹ Name, p. 12`), for a provider with no richer markup. One source
 * and page share a number; a citation of a span outside the text is left out.
 */
export const withFootnotes = (args: {
  text: string;
  citations: readonly AnswerCitation[];
}): string => {
  const { text } = args;
  // A span counts code points, and a string UTF-16 units.
  const points = [...text];
  const placed = args.citations
    .filter(({ end, start }) => {
      return start >= 0 && start <= end && end <= points.length;
    })
    .sort((a, b) => {
      return a.end - b.end || a.start - b.start;
    });
  if (placed.length === 0) return text;

  const placeOf = markerPlaces(text);
  const notes: string[] = [];
  const markers = new Map<number, { numbers: number[]; ownLine: boolean }>();
  for (const citation of placed) {
    const note = noteOf(citation);
    if (!notes.includes(note)) notes.push(note);
    const number = notes.indexOf(note) + 1;
    const { at, ownLine } = placeOf(
      points.slice(0, citation.end).join('').length
    );
    const marker = markers.get(at) ?? { numbers: [], ownLine };
    if (!marker.numbers.includes(number)) marker.numbers.push(number);
    markers.set(at, marker);
  }

  let marked = '';
  let from = 0;
  for (const [at, { numbers, ownLine }] of [...markers].sort(([a], [b]) => {
    return a - b;
  })) {
    marked += `${text.slice(from, at)}${ownLine ? '\n' : ''}${markerOf(numbers)}`;
    from = at;
  }
  const list = notes.map((note, index) => {
    return `${superscript(index + 1)} ${note}`;
  });
  return `${marked}${text.slice(from)}\n\n${list.join('\n')}`;
};
