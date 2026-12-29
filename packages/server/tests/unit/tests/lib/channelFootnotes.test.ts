import type { AnswerCitation } from 'src/lib/channelDefinition';
import { withFootnotes } from 'src/lib/channelFootnotes';

// Where a marker lands depends on the span, the order and the pages of every
// citation together, which no answer of a stub model covers.

const cite = (
  start: number,
  end: number,
  source: Partial<AnswerCitation> = {}
): AnswerCitation => {
  return { start, end, sourceName: 'Bula', page: 12, pageEnd: 12, ...source };
};

test.each<[string, string, AnswerCitation[], string]>([
  ['no citation', 'Oi.', [], 'Oi.'],
  [
    'one source and page',
    'Máx 40 mg.',
    [cite(0, 10)],
    'Máx 40 mg.¹\n\n¹ Bula, p. 12',
  ],
  [
    'a source with no page',
    'Sim',
    [cite(0, 3, { page: null, pageEnd: null })],
    'Sim¹\n\n¹ Bula',
  ],
  [
    'pages in a range',
    'Sim',
    [cite(0, 3, { pageEnd: 14 })],
    'Sim¹\n\n¹ Bula, pp. 12–14',
  ],
  [
    'a source cited twice under one number',
    'A e B',
    [cite(4, 5), cite(0, 1)],
    'A¹ e B¹\n\n¹ Bula, p. 12',
  ],
  [
    'two sources at one place',
    'A.',
    [cite(0, 1), cite(0, 1, { sourceName: 'Guia', page: null })],
    'A¹˒².\n\n¹ Bula, p. 12\n² Guia',
  ],
  [
    'one source twice at one place, marked once',
    'A.',
    [cite(0, 1), cite(0, 1)],
    'A¹.\n\n¹ Bula, p. 12',
  ],
  // An emoji is one code point and two UTF-16 units.
  ['a span after an emoji', '👋 A.', [cite(2, 3)], '👋 A¹.\n\n¹ Bula, p. 12'],
  [
    'a span that ends after a closing mark, inside it',
    '**40 mg.** e',
    [cite(0, 10)],
    '**40 mg.¹** e\n\n¹ Bula, p. 12',
  ],
  ['a span of code after it', '`a` b', [cite(0, 3)], '`a`¹ b\n\n¹ Bula, p. 12'],
  [
    'a block of code under its fence',
    '```\na\n```\nb',
    [cite(0, 9)],
    '```\na\n```\n¹\nb\n\n¹ Bula, p. 12',
  ],
  [
    'a source whose name reads as markdown',
    'A',
    [cite(0, 1, { sourceName: '__a__.md', page: null })],
    'A¹\n\n¹ \\_\\_a\\_\\_.md',
  ],
  ['a span outside the text', 'A', [cite(0, 9), cite(-1, 1)], 'A'],
])('marks %s', (_, text, citations, expected) => {
  expect(withFootnotes({ text, citations })).toBe(expected);
});

test('numbers past nine in superscript', () => {
  const citations = Array.from({ length: 10 }, (_, index) => {
    return cite(index, index + 1, { sourceName: `S${index}`, page: null });
  });

  const text = withFootnotes({ text: 'abcdefghij', citations });

  expect(text).toContain('j¹⁰');
  expect(text).toContain('\n¹⁰ S9');
});
