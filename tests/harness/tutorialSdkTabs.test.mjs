// Every SDK tab of a tutorial page typechecks against the SDK's types
// (`tutorialSdkTabs.mjs`).
// Run: pnpm run test:harness, which generates the SDK first.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkSdkTabs } from './tutorialSdkTabs.mjs';

const TUTORIALS = fileURLToPath(
  new URL('../../packages/website/docs/tutorials/', import.meta.url)
);

const sdk = (...lines) => {
  return [
    '<TabItem value="sdk">',
    '',
    '```ts',
    ...lines,
    '```',
    '',
    '</TabItem>',
  ];
};

const LOGIN = [
  "import { NaturaliEngineClient } from '@naturali/engine-sdk';",
  '',
  "const naturaliEngine = new NaturaliEngineClient({ baseUrl: 'http://localhost:5047' });",
];

const PROJECT = [
  'const { data: project, error } = await naturaliEngine.projects.createProject({',
  "  body: { name: 'Demo' },",
  '});',
  'if (error) throw new Error(JSON.stringify(error));',
];

const findingsOf = (...parts) => {
  const markdown = parts.flat().join('\n');
  return checkSdkTabs({ pages: [{ name: 'page.md', markdown }] }).map((f) => {
    return `${f.page}:${f.line} ${f.code}`;
  });
};

describe('an SDK tab', () => {
  test('reading a field the response does not carry is a finding', () => {
    assert.deepEqual(
      findingsOf(
        '## Step 1',
        sdk(...LOGIN, ...PROJECT, 'console.log(project.no_such_field);')
      ),
      ['page.md:12 TS2339']
    );
  });

  test('calling a method the SDK does not have is a finding', () => {
    assert.deepEqual(
      findingsOf(
        sdk(...LOGIN, 'await naturaliEngine.projects.makeProject({});')
      ),
      ['page.md:7 TS2339']
    );
  });

  test('reading a field one branch of a response union lacks is a finding', () => {
    assert.deepEqual(
      findingsOf(
        sdk(
          ...LOGIN,
          'const { data: reply } = await naturaliEngine.sessions.addSessionMessage({',
          "  path: { session_id: 'ses_1' },",
          "  body: { message: 'Hi' },",
          '});',
          'console.log(reply.status);'
        )
      ),
      ['page.md:11 TS2339']
    );
  });

  test('sees the names earlier tabs declare and may declare one again', () => {
    assert.deepEqual(
      findingsOf(
        sdk(...LOGIN),
        sdk(...PROJECT),
        sdk(
          "import { type GetProjectResponse } from '@naturali/engine-sdk';",
          'const { data: again, error } = await naturaliEngine.projects.getProject({',
          '  path: { project_id: project.id },',
          '});',
          'if (error) throw new Error(JSON.stringify(error));',
          'const kept: GetProjectResponse = again;',
          'console.log(kept.name);'
        )
      ),
      []
    );
  });

  test('a name no earlier tab declares is a finding', () => {
    assert.deepEqual(findingsOf(sdk(...LOGIN, 'console.log(PROJECT_ID);')), [
      'page.md:7 TS2304',
    ]);
  });
});

describe('every tutorial page', () => {
  const files = readdirSync(TUTORIALS).filter((f) => {
    return f.endsWith('.md');
  });
  // Memoized outcome, not a `before` hook: a hook's error cancels each page's
  // test without its message, so a missing SDK would not name its step there.
  let outcome;
  const allFindings = () => {
    outcome ??= (() => {
      try {
        const pages = files.map((name) => {
          return { name, markdown: readFileSync(TUTORIALS + name, 'utf8') };
        });
        return { findings: checkSdkTabs({ pages }) };
      } catch (error) {
        return { error };
      }
    })();
    if (outcome.error) throw outcome.error;
    return outcome.findings;
  };
  for (const file of files) {
    test(file, () => {
      const where = allFindings()
        .filter((f) => {
          return f.page === file;
        })
        .map((f) => {
          return `${f.page}:${f.line} ${f.code}: ${f.message}`;
        });
      assert.deepEqual(
        where,
        [],
        'Call only what the SDK has and read only fields its response types carry.'
      );
    });
  }
});
