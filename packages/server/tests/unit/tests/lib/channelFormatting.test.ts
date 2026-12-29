import type { ChannelFormatting } from 'src/lib/channelDefinition';
import { formatAnswer } from 'src/lib/channelFormatting';

// What an answer becomes depends on how its marks nest, touch words and fall
// around a cut, for each formatting: far more inputs than turns can cover.

const format = (args: {
  text: string;
  formatting: ChannelFormatting;
  limit?: number;
}) => {
  return formatAnswer({ limit: 4096, ...args });
};

const ANSWER = [
  '## Plans & **prices**',
  'The **starter** plan is *cheap*, not ~~free~~.',
  '',
  '- run `a_b * c`',
  '* see [the site](https://example.com/a?b=1&c=2)',
  '  1. nested',
  '',
  '```js',
  'if (a < b) **c**',
  '```',
].join('\n');

test.each<[ChannelFormatting, string]>([
  ['markdown', ANSWER],
  [
    'whatsapp_markup',
    [
      '*Plans & prices*',
      'The *starter* plan is _cheap_, not ~free~.',
      '',
      '- run `a_b * c`',
      '- see the site (https://example.com/a?b=1&c=2)',
      '  1. nested',
      '',
      '```',
      'if (a < b) **c**',
      '```',
    ].join('\n'),
  ],
  [
    'mrkdwn',
    [
      '*Plans &amp; prices*',
      'The *starter* plan is _cheap_, not ~free~.',
      '',
      '- run `a_b * c`',
      '- see <https://example.com/a?b=1&amp;c=2|the site>',
      '  1. nested',
      '',
      '```',
      'if (a &lt; b) **c**',
      '```',
    ].join('\n'),
  ],
  [
    'html',
    [
      '<b>Plans &amp; prices</b>',
      'The <b>starter</b> plan is <i>cheap</i>, not <s>free</s>.',
      '',
      '- run <code>a_b * c</code>',
      '- see <a href="https://example.com/a?b=1&amp;c=2">the site</a>',
      '  1. nested',
      '',
      '<pre>if (a &lt; b) **c**</pre>',
    ].join('\n'),
  ],
  [
    'plain',
    [
      'Plans & prices',
      'The starter plan is cheap, not free.',
      '',
      '- run a_b * c',
      '- see the site (https://example.com/a?b=1&c=2)',
      '  1. nested',
      '',
      'if (a < b) **c**',
    ].join('\n'),
  ],
])('%s', (formatting, expected) => {
  expect(format({ text: ANSWER, formatting })).toEqual([expected]);
});

test.each<[string, string, string]>([
  ['an unpaired mark', '2 * 3 and **open', '2 * 3 and **open'],
  ['an escaped mark', String.raw`\*literal\*`, '*literal*'],
  ['a name with underscores', 'a snake_case_name', 'a snake_case_name'],
  ['bold and italic at once', '***both***', '_*both*_'],
  ['bold over two lines', '**one\ntwo**', '*one*\n*two*'],
  ['a mark inside a word', 'un**believ**able', 'unbelievable'],
  ['bold inside bold', '__a **b** c__', '*a b c*'],
  [
    'a bare address with marks',
    'https://example.com/_a_/b',
    'https://example.com/_a_/b',
  ],
  ['an address in brackets', '<https://example.com>', 'https://example.com'],
  ['a bare site', 'www.example.com', 'www.example.com'],
  [
    'a masked contact',
    'Linked to p•••@example.com',
    'Linked to p•••@example.com',
  ],
  ['an e-mail', 'ana_b@example.com', 'ana_b@example.com'],
  [
    'an image',
    '![A chart](https://example.com/c.png)',
    'A chart (https://example.com/c.png)',
  ],
  [
    'an image with no text',
    '![](https://example.com/c.png)',
    'https://example.com/c.png',
  ],
  ['a quote', '> **a**\n> b\n>\n> c', '> *a*\n> b\n>\n> c'],
  ['a line', 'a\n\n---\n\nb', 'a\n\n---\n\nb'],
  ['a hard break', 'a  \nb', 'a\nb'],
  ['HTML', '<b>a</b><br>', '<b>a</b><br>'],
  ['a reference', '[a]: https://example.com', '[a]: https://example.com'],
  ['a table', '| **a** |\n|---|\n| 1 |', '| *a* |\n|---|\n| 1 |'],
  ['a list from three', '3. a\n4. b', '3. a\n4. b'],
  ['a list with gaps', '- a\n\n- b', '- a\n\n- b'],
  ['an indented line', 'a\n\n    b', 'a\n\nb'],
  ['nothing', ' \n', ''],
])('%s in whatsapp_markup', (_, text, expected) => {
  expect(format({ text, formatting: 'whatsapp_markup' }).join('')).toBe(
    expected
  );
});

describe('a long answer', () => {
  test('is measured as it is sent', () => {
    // 12 characters as written, 10 as sent.
    expect(
      format({ text: '**aaa** bbbb', formatting: 'whatsapp_markup', limit: 10 })
    ).toEqual(['*aaa* bbbb']);
    expect(format({ text: 'a & b', formatting: 'html', limit: 6 })).toEqual([
      'a',
      '&amp;',
      'b',
    ]);
  });

  test.each<[ChannelFormatting, string[]]>([
    ['markdown', ['**aaaa bbbb**', '**cccc**']],
    ['whatsapp_markup', ['*aaaa bbbb*', '*cccc*']],
    ['html', ['<b>aaaa</b>', '<b>bbbb</b>', '<b>cccc</b>']],
  ])('closes and opens again a mark it divides, in %s', (formatting, parts) => {
    expect(
      format({ text: '**aaaa bbbb cccc**', formatting, limit: 14 })
    ).toEqual(parts);
  });

  test.each<[ChannelFormatting, string[]]>([
    ['markdown', ['```js\n  a;\n```', '```js\n  b;\n```']],
    ['whatsapp_markup', ['```\n  a;\n```', '```\n  b;\n```']],
    ['html', ['<pre>  a;</pre>', '<pre>  b;</pre>']],
  ])(
    'keeps the lines of a divided block of code, in %s',
    (formatting, parts) => {
      expect(
        format({ text: '```js\n  a;\n  b;\n```', formatting, limit: 15 })
      ).toEqual(parts);
    }
  );

  test.each<[ChannelFormatting, string[]]>([
    ['markdown', ['**aaaa *bbbb***', '***cccc* dddd**']],
    ['whatsapp_markup', ['*aaaa _bbbb_*', '*_cccc_ dddd*']],
    ['html', ['<b>aaaa <i>bbbb</i></b>', '<b><i>cccc</i> dddd</b>']],
  ])('closes the inner of two marks first, in %s', (formatting, parts) => {
    const text = '**aaaa *bbbb cccc* dddd**';
    const limit = Math.max(
      ...parts.map((part) => {
        return part.length;
      })
    );
    expect(format({ text, formatting, limit })).toEqual(parts);
  });

  test('moves a link whole to the next part', () => {
    const link = '[a b](https://e.co)';
    expect(
      format({ text: `aaaa aaaa ${link}`, formatting: 'markdown', limit: 20 })
    ).toEqual(['aaaa aaaa', link]);
  });

  test('is cut anywhere where one link is over the limit', () => {
    const text = `[a](https://e.co/${'x'.repeat(30)})`;
    const parts = format({ text, formatting: 'markdown', limit: 20 });
    expect(parts.join('')).toBe(text);
    expect(
      parts.every((part) => {
        return part.length <= 20;
      })
    ).toBe(true);
  });

  test.each<ChannelFormatting>([
    'markdown',
    'whatsapp_markup',
    'mrkdwn',
    'html',
    'plain',
  ])('never passes the limit nor loses a word, in %s', (formatting) => {
    const text = `${ANSWER}\n\n${'**lorem *ipsum* dolor** sit `amet` '.repeat(9)}`;
    const words = (parts: string[]) => {
      return parts.join(' ').match(/lorem|ipsum|dolor|sit|amet/g);
    };
    const whole = format({ text, formatting });
    for (let limit = 60; limit < 140; limit += 1) {
      const parts = format({ text, formatting, limit });
      expect(
        Math.max(
          ...parts.map((part) => {
            return part.length;
          })
        )
      ).toBeLessThanOrEqual(limit);
      expect(words(parts)).toEqual(words(whole));
    }
  });
});
