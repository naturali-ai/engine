import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';

/**
 * A script a workflow runs decides that workflow's verdict. Under `.github/` it
 * needs a code owner's approval (CODEOWNERS); elsewhere it needs none, so each
 * script run from outside `.github/` is named here and reviewed as such.
 */

const ROOT = new URL('../..', import.meta.url).pathname;

const OUTSIDE_GITHUB = ['scripts/mergeCoverage.mjs', 'tests/compose-test.sh'];

const SCRIPT_RUN =
  /(?<![^\s;&|])(?:(?:node|bash|sh|tsx|python3?)\s+(?:--?[\w-]+(?:=\S+)?\s+)*(?<invoked>[\w./-]+\.(?:mjs|cjs|js|ts|sh|py))|\.\/(?<executed>[\w./-]+))/g;

export const scriptsRunBy = ({ text }) => {
  const code = text
    .split('\n')
    .filter((line) => {
      return !/^\s*#/.test(line);
    })
    .join('\n');
  return [...code.matchAll(SCRIPT_RUN)].map((match) => {
    return (match.groups.invoked ?? match.groups.executed).replace(/^\.\//, '');
  });
};

describe('scripts a workflow runs', () => {
  test('reads interpreter and direct invocations, not inline code or comments', () => {
    assert.deepEqual(
      scriptsRunBy({
        text: [
          '        run: node scripts/a.mjs --flag',
          '        run: bash tests/b.sh',
          '        run: ./tools/c',
          '        run: node --test ./d.test.mjs',
          '        run: echo "$(node -e "require(\'./e.json\')")"',
          '        run: pnpm publish --no-git-checks',
          '      # node scripts/commented.mjs',
        ].join('\n'),
      }),
      ['scripts/a.mjs', 'tests/b.sh', 'tools/c', 'd.test.mjs']
    );
  });

  const workflows = globSync('*.{yml,yaml}', {
    cwd: `${ROOT}.github/workflows`,
  });

  for (const workflow of workflows) {
    test(`${workflow} runs no script outside .github/ the list does not name`, () => {
      const unlisted = scriptsRunBy({
        text: readFileSync(`${ROOT}.github/workflows/${workflow}`, 'utf-8'),
      }).filter((script) => {
        return (
          !script.startsWith('.github/') && !OUTSIDE_GITHUB.includes(script)
        );
      });
      assert.deepEqual(unlisted, []);
    });
  }
});
