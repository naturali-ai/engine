import {
  isFinalRefusal,
  postFailure,
  postRefused,
  resendDelayMs,
  retryAfterHeaderMs,
} from 'src/lib/channelPost';
import { splitText } from 'src/lib/channelText';
import { providerWords } from 'src/lib/providerRefusal';
import { INTERNAL_FAILURE, toStoredError } from 'src/lib/storedError';

// What a kind's `post` throws and how long a resend waits: no kind of this
// deployment throws one, and the waits are too long for the flow's own tests.

const waitAfter = (args: {
  failures: number;
  refusal: Omit<Parameters<typeof postRefused>[0], 'said'>;
}) => {
  const error = toStoredError({
    error: postRefused({ said: null, ...args.refusal }),
    opaque: INTERNAL_FAILURE,
    label: 'test',
  });
  return resendDelayMs({ failures: args.failures, error });
};

describe('a refused post', () => {
  test.each([
    [{ status: null }, false],
    [{ status: 408 }, false],
    [{ status: 429 }, false],
    [{ status: 503 }, false],
    [{ status: 400 }, true],
    [{ status: 503, final: true }, true],
    [{ status: 400, transient: true }, false],
    // The contact would wait longer than an answer is worth.
    [{ status: 429, retryAfterMs: 61_000 }, true],
  ])('%j is final: %s', (refusal, final) => {
    expect(isFinalRefusal(postRefused({ said: null, ...refusal }))).toBe(final);
  });

  test('anything else thrown is a provider that gave no answer', () => {
    const failure = postFailure(new TypeError('fetch failed'));

    expect(failure).toMatchObject({
      code: 'CHANNEL_PROVIDER_UNAVAILABLE',
      meta: { provider_status: null },
    });
    expect(failure.message).not.toContain('fetch failed');
  });
});

describe('the words of a provider', () => {
  test('are kept without the credential, a number or an excess', () => {
    const words = providerWords({
      code: '131026',
      message: `Bearer tok-1 cannot reach +55 (11) 99999-8888 (#131026) ${'x'.repeat(400)}`,
      secret: 'tok-1',
    });

    expect(words.code).toBe('131026');
    expect(words.message).toMatch(
      /^Bearer \[redacted\] cannot reach \[number\] \(#131026\) x+$/
    );
    expect(words.message).toHaveLength(300);
  });

  test('are null where it gave none', () => {
    expect(providerWords({ code: null, message: '', secret: 'tok-1' })).toEqual(
      { code: null, message: null }
    );
  });
});

describe('the wait before a resend', () => {
  test('is four times longer each', () => {
    const refusal = { status: 503 };
    for (const [failures, base] of [
      [1, 1000],
      [2, 4000],
      [3, 16_000],
    ]) {
      const wait = waitAfter({ failures, refusal });
      expect(wait).toBeGreaterThanOrEqual(base * 0.75);
      expect(wait).toBeLessThanOrEqual(base * 1.25);
    }
  });

  test('is at least what the provider asks', () => {
    expect(
      waitAfter({ failures: 1, refusal: { status: 503, retryAfterMs: 9000 } })
    ).toBe(9000);
    expect(
      waitAfter({
        failures: 1,
        refusal: { status: 429, rateLimitResetMs: 8000 },
      })
    ).toBe(8000);
    // The limit's window did not refuse this one.
    expect(
      waitAfter({
        failures: 1,
        refusal: { status: 503, rateLimitResetMs: 8000 },
      })
    ).toBeLessThan(2000);
  });

  test('reads `Retry-After` as seconds or a date', () => {
    expect(retryAfterHeaderMs('3')).toBe(3000);
    expect(
      retryAfterHeaderMs(new Date(Date.now() + 5000).toUTCString())
    ).toBeGreaterThan(3000);
    expect(retryAfterHeaderMs('soon')).toBeNull();
    expect(retryAfterHeaderMs(null)).toBeNull();
  });
});

describe('splitText', () => {
  const split = (args: { text: string; limit: number }) => {
    return splitText({
      marked: { text: args.text, spans: [], atoms: [] },
      limit: args.limit,
    });
  };

  test('leaves a text within the limit whole, and a blank one empty', () => {
    expect(split({ text: ' hi ', limit: 10 })).toEqual(['hi']);
    expect(split({ text: ' \n', limit: 10 })).toEqual([]);
  });

  test('cuts at a paragraph, then a line, then a word', () => {
    expect(split({ text: 'aaaa bb\n\ncccc', limit: 10 })).toEqual([
      'aaaa bb',
      'cccc',
    ]);
    expect(split({ text: 'aaaa bb\ncccc', limit: 10 })).toEqual([
      'aaaa bb',
      'cccc',
    ]);
    expect(split({ text: 'aaaa bbb cccc', limit: 10 })).toEqual([
      'aaaa bbb',
      'cccc',
    ]);
  });

  test('cuts an unbroken text at the limit, never inside a character', () => {
    const parts = split({ text: 'a😀😀😀', limit: 4 });

    expect(parts).toEqual(['a😀', '😀😀']);
  });
});
