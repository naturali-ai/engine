// Every tutorial names the server as `.claude/rules/tutorials.md` § Env block
// says: `NATURALI_ENGINE_BASE_URL`, set to the bare origin, in CLI and curl.
// Run: pnpm run test:harness
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const TUTORIALS = fileURLToPath(
  new URL('../../packages/website/docs/tutorials/', import.meta.url)
);

const BASE_URL_EXPORT = /^\s*export NATURALI_ENGINE_BASE_URL=(\S*)/;

const envFindings = (markdown) => {
  return markdown.split('\n').flatMap((text, i) => {
    if (/\bNATURALI_ENGINE_URL\b/.test(text)) {
      return [`${i + 1}: names NATURALI_ENGINE_URL`];
    }
    const value = text.match(BASE_URL_EXPORT)?.[1];
    if (value !== undefined && value !== 'http://localhost:5047') {
      return [`${i + 1}: NATURALI_ENGINE_BASE_URL=${value}`];
    }
    return [];
  });
};

describe('a tutorial env block', () => {
  test('naming NATURALI_ENGINE_URL is a finding', () => {
    assert.deepEqual(
      envFindings(
        '```bash\nexport NATURALI_ENGINE_URL=http://localhost:5047\n```'
      ),
      ['2: names NATURALI_ENGINE_URL']
    );
  });

  test('a base URL with /api/v1 is a finding', () => {
    assert.deepEqual(
      envFindings(
        'export NATURALI_ENGINE_BASE_URL=http://localhost:5047/api/v1'
      ),
      ['1: NATURALI_ENGINE_BASE_URL=http://localhost:5047/api/v1']
    );
  });

  test('the bare origin is no finding', () => {
    assert.deepEqual(
      envFindings(
        'export NATURALI_ENGINE_BASE_URL=http://localhost:5047   # CLI and curl'
      ),
      []
    );
  });

  const pages = readdirSync(TUTORIALS).filter((name) => {
    return name.endsWith('.md');
  });

  for (const name of pages) {
    test(`${name} sets NATURALI_ENGINE_BASE_URL only`, () => {
      const markdown = readFileSync(`${TUTORIALS}${name}`, 'utf8');
      assert.deepEqual(envFindings(markdown), []);
    });
  }
});
