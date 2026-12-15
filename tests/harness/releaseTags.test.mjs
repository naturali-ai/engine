import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { newestTaggedVersion } from './releaseTags.mjs';

describe('newest tagged version on fixtures', () => {
  test('skips every untagged version, not only the latest', () => {
    const tagged = new Set(['0.172.4', '0.172.3']);
    assert.equal(
      newestTaggedVersion({
        versions: ['0.173.1', '0.173.0', '0.172.4', '0.172.3'],
        isTagged: (version) => {
          return tagged.has(version);
        },
      }),
      '0.172.4'
    );
  });

  test('no tagged version fails closed', () => {
    assert.throws(() => {
      return newestTaggedVersion({
        versions: ['0.1.0'],
        isTagged: () => {
          return false;
        },
      });
    });
  });
});
