import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';

import { markdownLinkProblems } from './checkAgentSurfaces';
import {
  absoluteMarkdownLinks,
  absoluteMarkdownLinksInBuild,
  linksOutsideBase,
} from './markdownLinks';

const buildWith = (files: Record<string, string>): string => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'markdown-links-'));
  for (const [relativePath, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(outDir, relativePath)), {
      recursive: true,
    });
    fs.writeFileSync(path.join(outDir, relativePath), contents, 'utf-8');
  }
  return outDir;
};

test('a root-relative link becomes absolute under the base', () => {
  assert.equal(
    absoluteMarkdownLinks({
      markdown: 'See [IAM](/docs/modules/iam#policies) and [404](/404.md).',
    }),
    'See [IAM](https://naturali.ai/engine/docs/modules/iam#policies) and [404](https://naturali.ai/engine/404.md).'
  );
});

test('a link already under the base gets the origin, not the base twice', () => {
  assert.equal(
    absoluteMarkdownLinks({ markdown: '[intro](/engine/docs/introduction)' }),
    '[intro](https://naturali.ai/engine/docs/introduction)'
  );
});

test('relative, anchor, absolute and protocol-relative links are kept', () => {
  const markdown =
    '[a](./knowledge.md) [b](../x.md#y) [c](#producers) [d](https://example.com/x) [e](//cdn.example.com/x)';

  assert.equal(absoluteMarkdownLinks({ markdown }), markdown);
  assert.deepEqual(linksOutsideBase({ markdown }), []);
});

test('a root-relative link outside the base is reported', () => {
  assert.deepEqual(
    linksOutsideBase({
      markdown: '[a](/docs/x) [b](/engine/docs/y) [c](/openapi.json)',
    }),
    ['/docs/x', '/openapi.json']
  );
});

test('the check fails on a twin or llms-full.txt carrying a root-relative link', () => {
  const outDir = buildWith({
    'docs/introduction.md': '[IAM](/docs/modules/iam)',
    'llms-full.txt': '[a](/docs/a) [b](/docs/b)',
    'about.md': '[ok](https://naturali.ai/engine/docs/introduction)',
    'index.html': '<a href="/docs/x">html is rendered with the base</a>',
  });

  assert.deepEqual(markdownLinkProblems({ outDir }), [
    '/docs/introduction.md links 1 root-relative paths outside /engine/ (first: /docs/modules/iam; run markdownLinks.ts)',
    '/llms-full.txt links 2 root-relative paths outside /engine/ (first: /docs/a; run markdownLinks.ts)',
  ]);
});

test('the rewrite leaves the check nothing to report', () => {
  const outDir = buildWith({
    'docs/introduction.md': '[IAM](/docs/modules/iam)',
    '404.md': '[home](/docs/introduction)',
    'llms-full.txt': '[a](/docs/a)',
    'llms.txt': '[b](https://naturali.ai/engine/docs/b.md)',
  });

  assert.deepEqual(absoluteMarkdownLinksInBuild({ outDir }), { rewritten: 3 });
  assert.deepEqual(markdownLinkProblems({ outDir }), []);
});

test('the Markdown copies link a file of a package at the release', () => {
  const file = 'https://github.com/naturali-ai/engine/tree/main/packages/a';
  const outDir = buildWith({ 'llms-full.txt': `[a](${file})` });

  absoluteMarkdownLinksInBuild({ outDir });
  assert.doesNotMatch(
    fs.readFileSync(path.join(outDir, 'llms-full.txt'), 'utf-8'),
    /\/main\//
  );
});
