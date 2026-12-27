import { createHash } from 'node:crypto';

import { commit, digest } from 'src/index';

const salt = new Uint8Array(16).fill(7);

const sha256 = (...parts: (string | Uint8Array)[]) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);
  return hash.digest('hex');
};

describe('digests', () => {
  test('a digest is the SHA-256 of the canonical JSON', () => {
    expect(digest({ b: 1.0, a: 'é' })).toBe(
      `sha256:${sha256('{"a":"é","b":1}')}`
    );
    expect(digest({})).toBe(
      'sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a'
    );
  });

  test('a commitment puts the salt first and says it is salted', () => {
    expect(commit({ value: true, salt })).toBe(
      `sha256s:${sha256(salt, 'true')}`
    );
    expect(commit({ value: true, salt: new Uint8Array(16) })).not.toBe(
      commit({ value: true, salt })
    );
  });

  test.each([0, 15, 17])('a salt of %i bytes is refused', (length) => {
    expect(() => {
      return commit({ value: true, salt: new Uint8Array(length) });
    }).toThrow(RangeError);
  });
});
