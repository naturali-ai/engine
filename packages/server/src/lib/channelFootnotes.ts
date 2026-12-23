import type { AnswerCitation } from './channelDefinition';

const SUPERSCRIPT_DIGITS = '⁰¹²³⁴⁵⁶⁷⁸⁹';

const superscript = (n: number): string => {
  return [...String(n)]
    .map((digit) => {
      return SUPERSCRIPT_DIGITS[Number(digit)];
    })
    .join('');
};

const noteOf = ({ page, pageEnd, sourceName }: AnswerCitation): string => {
  if (page === null) return sourceName;
  return pageEnd !== null && pageEnd !== page
    ? `${sourceName}, pp. ${page}–${pageEnd}`
    : `${sourceName}, p. ${page}`;
};

const marker = (numbers: readonly number[]): string => {
  return numbers.map(superscript).join('˒');
};

/**
 * The text with a superscript number after each cited span and the notes at its
 * end (`¹ Name, p. 12`), for a provider with no richer markup. One source and
 * page share a number; a citation of a span outside the text is left out.
 */
export const withFootnotes = (args: {
  text: string;
  citations: readonly AnswerCitation[];
}): string => {
  const points = [...args.text];
  const placed = args.citations
    .filter(({ end, start }) => {
      return start >= 0 && start <= end && end <= points.length;
    })
    .sort((a, b) => {
      return a.end - b.end || a.start - b.start;
    });
  if (placed.length === 0) return args.text;

  const notes: string[] = [];
  const numbersAt = new Map<number, number[]>();
  for (const citation of placed) {
    const note = noteOf(citation);
    if (!notes.includes(note)) notes.push(note);
    const number = notes.indexOf(note) + 1;
    const numbers = numbersAt.get(citation.end) ?? [];
    if (!numbers.includes(number)) numbers.push(number);
    numbersAt.set(citation.end, numbers);
  }

  const marked = [...points, ''].map((point, offset) => {
    return `${marker(numbersAt.get(offset) ?? [])}${point}`;
  });
  const list = notes.map((note, index) => {
    return `${superscript(index + 1)} ${note}`;
  });
  return `${marked.join('')}\n\n${list.join('\n')}`;
};
