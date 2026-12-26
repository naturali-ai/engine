import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';

import { pinToRelease } from './releasedLinks';

const REPO = 'https://github.com/naturali-ai/engine';
const LERNA = path.resolve(__dirname, '../../../lerna.json');

test('a link to a file of a package goes to the released version', () => {
  const { version } = JSON.parse(fs.readFileSync(LERNA, 'utf-8'));
  assert.equal(
    pinToRelease({
      markdown: `[a](${REPO}/tree/main/packages/a) ${REPO}/blob/main/packages/b`,
    }),
    `[a](${REPO}/tree/v${version}/packages/a) ${REPO}/blob/v${version}/packages/b`
  );
});

test('any other link stays as it is', () => {
  const others = `${REPO}/blob/main/README.md ${REPO}/tree/v0.1.0/packages/a`;
  assert.equal(pinToRelease({ markdown: others }), others);
});
