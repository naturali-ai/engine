import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

import { assertNodeEngine } from '../../packages/server/tests/unit/nodeEngine.mjs';

const MESSAGE = (found) => {
  return `needs Node ^26.13.0 (engines in the root package.json), found ${found}: install it (e.g. \`nvm install 26\`) and run again`;
};

/**
 * The server tests run only on the Node the root `package.json` names: an older
 * one fails unrelated tests (its bundled undici rejects the egress guard's
 * dispatcher), so the Jest config stops on this check before any file runs.
 */
describe('server tests Node engine', () => {
  for (const version of ['22.24.0', '24.3.0', '26.12.9', '27.0.0']) {
    test(`stops on Node ${version}`, () => {
      assert.throws(
        () => {
          return assertNodeEngine({ version, range: '^26.13.0' });
        },
        { message: MESSAGE(version) }
      );
    });
  }

  for (const version of ['26.13.0', '26.13.4', '26.15.1']) {
    test(`accepts Node ${version}`, () => {
      assert.doesNotThrow(() => {
        return assertNodeEngine({ version, range: '^26.13.0' });
      });
    });
  }

  for (const range of [undefined, '>=26', '26.x', '^26']) {
    test(`refuses an engines range it cannot read: ${range}`, () => {
      assert.throws(
        () => {
          return assertNodeEngine({ version: '26.15.1', range });
        },
        {
          message: `cannot read engines.node ${range} in the root package.json: write it as ^MAJOR.MINOR.PATCH`,
        }
      );
    });
  }

  test('the Jest config checks the running Node', () => {
    const config = fs.readFileSync(
      new URL(
        '../../packages/server/tests/unit/jest.config.ts',
        import.meta.url
      ),
      'utf8'
    );
    assert.match(
      config,
      /assertNodeEngine\(\{\s*version: process\.versions\.node,/
    );
  });
});
