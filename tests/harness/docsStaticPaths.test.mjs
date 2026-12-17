import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test } from 'node:test';
import * as url from 'node:url';

/**
 * The docs are served under a base URL (`/engine/`). Markdown links and
 * images resolve under it; a JSX `src` or `href` starting with `/` does not,
 * so it points outside the site and the image breaks.
 */

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

const DOCS = path.resolve(__dirname, '../../packages/website/docs');

const ROOT_ABSOLUTE_JSX = /\b(?:src|href)=["']\/(?!\/)/;

const pages = (dir) => {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return pages(full);
    return /\.mdx?$/.test(entry.name) ? [full] : [];
  });
};

test('no docs page names a root-absolute path in JSX', () => {
  const offenders = pages(DOCS).filter((file) => {
    return ROOT_ABSOLUTE_JSX.test(fs.readFileSync(file, 'utf-8'));
  });
  assert.deepEqual(
    offenders.map((file) => {
      return path.relative(DOCS, file);
    }),
    []
  );
});
