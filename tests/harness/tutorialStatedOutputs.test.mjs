// A tutorial page states no output value that no assertion of its step covers,
// unless it marks it as model-written (`tutorialStatedOutputs.mjs`).
// Run: pnpm run test:harness
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { scanStatedOutputs } from './tutorialStatedOutputs.mjs';

const TUTORIALS = fileURLToPath(
  new URL('../../packages/website/docs/tutorials/', import.meta.url)
);

const cli = (bash) => {
  return ['<TabItem value="cli">', '', '```bash', bash, '```', ''];
};

const page = (...parts) => {
  return parts.flat().join('\n');
};

const findings = (markdown) => {
  return scanStatedOutputs({ markdown }).findings;
};

describe('a stated output', () => {
  test('in the CLI tab with no assertion in its step is a finding', () => {
    const md = page(
      '## Step 1',
      cli("naturali-engine get-run | jq '{status}'"),
      'Expected output:',
      '',
      '```json',
      '{ "status": "completed" }',
      '```',
      '</TabItem>'
    );
    assert.deepEqual(findings(md), [
      {
        line: 10,
        form: 'block',
        reason: 'no `jq -e` or status annotation in its step',
      },
    ]);
  });

  test('is covered by `jq -e` in its step', () => {
    const md = page(
      '## Step 1',
      cli('naturali-engine get-run | jq -e \'select(.status == "completed")\''),
      '```json',
      '{ "status": "completed" }',
      '```',
      '</TabItem>'
    );
    assert.deepEqual(findings(md), []);
  });

  test('is covered by a status annotation in its step', () => {
    const md = page(
      '## Step 1',
      cli('# → 403\nnaturali-engine get-run'),
      '```json',
      '{ "code": "FORBIDDEN" }',
      '```',
      '</TabItem>'
    );
    assert.deepEqual(findings(md), []);
  });

  test('a retry or ignore annotation alone asserts nothing', () => {
    const md = page(
      '## Step 1',
      cli('# → ignore\nnaturali-engine get-run'),
      '```json',
      '{}',
      '```',
      '</TabItem>'
    );
    assert.equal(findings(md).length, 1);
  });
});

describe('a stated output is tied', () => {
  test('outside the tabs is tied to the last CLI step of its section', () => {
    const md = page(
      '## Step 1',
      '<Tabs>',
      cli('naturali-engine get-run | jq -e .id'),
      '</TabItem>',
      '</Tabs>',
      '',
      '```json',
      '{}',
      '```',
      '## Step 2',
      '',
      '```json',
      '{}',
      '```'
    );
    assert.deepEqual(findings(md), [
      {
        line: 17,
        form: 'block',
        reason: 'no CLI step in its section to assert it',
      },
    ]);
  });
});

describe('a marked or commented output', () => {
  test('marked model-written is no finding', () => {
    const md = page(
      '## Step 1',
      cli('naturali-engine generate'),
      "{/* model-written: the answer is the model's */}",
      '',
      '```json',
      '{ "content": "…" }',
      '```',
      '</TabItem>'
    );
    assert.deepEqual(findings(md), []);
  });

  test('a marker with no reason marks nothing', () => {
    const md = page(
      '## Step 1',
      cli('naturali-engine generate'),
      '{/* model-written */}',
      '```json',
      '{}',
      '```',
      '</TabItem>'
    );
    assert.equal(findings(md).length, 1);
  });

  test('a comment showing a value in an unasserted block is a finding', () => {
    const md = page(
      '## Step 1',
      cli(
        'naturali-engine list-memories | jq .\n# ["Alice prefers email"]\n# Prints the list'
      ),
      '</TabItem>'
    );
    assert.deepEqual(findings(md), [
      {
        line: 6,
        form: 'comment',
        reason: 'no `jq -e` or status annotation in its step',
      },
    ]);
  });

  test('blocks before the first CLI command and in other tabs state nothing', () => {
    const md = page(
      '```bash',
      'export NATURALI_ENGINE_BASE_URL=http://localhost:5047',
      '```',
      '<TabItem value="sdk">',
      '```json',
      '{}',
      '```',
      '</TabItem>',
      cli('naturali-engine get-run'),
      '</TabItem>',
      '```mermaid',
      'graph TD',
      '```'
    );
    assert.deepEqual(findings(md), []);
  });
});

describe('every tutorial page', () => {
  const pages = readdirSync(TUTORIALS).filter((f) => {
    return f.endsWith('.md');
  });
  for (const file of pages) {
    test(file, () => {
      const markdown = readFileSync(TUTORIALS + file, 'utf8');
      const where = findings(markdown).map((f) => {
        return `${file}:${f.line} ${f.form}: ${f.reason}`;
      });
      assert.deepEqual(
        where,
        [],
        'Assert the stated values with `jq -e` in the step, or put ' +
          '`{/* model-written: <reason> */}` above a fence a model writes.'
      );
    });
  }
});
