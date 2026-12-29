import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import * as url from 'node:url';

import { markdownPageNames } from './generatePageTwins';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const PAGES_DIR = path.resolve(__dirname, '..', 'src', 'pages');

test('every page under src/pages is Markdown and has a generated twin', () => {
  for (const entry of fs.readdirSync(PAGES_DIR)) {
    assert.ok(
      markdownPageNames().includes(path.basename(entry, path.extname(entry))),
      `${entry} has no generated Markdown twin (see scripts/generatePageTwins.ts)`
    );
  }
});

test('every built page has its Markdown twin', () => {
  // `turbo run test` depends on `build`, so the output is there in CI.
  const outDir = path.resolve(__dirname, '..', 'build');

  const pagesIn = (current: string): string[] => {
    return fs.readdirSync(current, { withFileTypes: true }).flatMap((entry) => {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) return pagesIn(absolute);
      if (entry.name !== 'index.html') return [];
      const uri = `/${path.relative(outDir, path.dirname(absolute))}`;
      return [uri === '/.' ? '/' : uri.split(path.sep).join('/')];
    });
  };

  const pages = pagesIn(outDir);
  assert.ok(
    pages.length > 100,
    `only ${pages.length} pages found in ${outDir}`
  );

  const missing = pages.filter((page) => {
    return !fs.existsSync(path.join(outDir, `${page}.md`));
  });
  assert.deepEqual(missing, []);
});
