import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, test } from 'node:test';
import * as url from 'node:url';

import { readRules } from './cssRules.mjs';

/**
 * The console paints with the naturali tokens: every colour role of each
 * theme is a `--naturali-*` token or one of the light-page roles the docs
 * theme also uses, and the typefaces are the brand's. A colour outside the
 * palette, a glow or a retired typeface fails here.
 */

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

const ROOT = path.resolve(__dirname, '../..');

const APP = path.join(ROOT, 'packages/app');

const APP_CSS = path.join(APP, 'src/index.css');

/** Light-page roles `packages/website/src/css/theme.css` sets as literals. */
const LIGHT_PAGE_ROLES = ['#e4e2dc', '#d9d6cf', '#c4c0b8', '#57534c'];

/** Destructive is a state colour, outside the brand palette. */
const STATE_COLORS = ['#b91c1c'];

const ROLES = [
  '--background',
  '--foreground',
  '--card',
  '--card-foreground',
  '--popover',
  '--popover-foreground',
  '--primary',
  '--primary-foreground',
  '--secondary',
  '--secondary-foreground',
  '--muted',
  '--muted-foreground',
  '--accent',
  '--accent-foreground',
  '--destructive',
  '--destructive-foreground',
  '--border',
  '--input',
  '--ring',
  '--signal',
  '--action',
  '--action-hover',
  '--action-foreground',
];

const THEME_SELECTORS = [':root', '.dark', ':root:not(.light)'];

const RETIRED = [
  /brand-cyan/,
  /shadow-glow/,
  /space-grotesk|Space Grotesk/i,
  /@fontsource\/inter\b|\bInter,/,
];

const sourceFiles = (dir) => {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(tsx?|css)$/.test(entry.name) ? [full] : [];
  });
};

/** Each retired pattern a file still holds, as `<file>: <pattern>`. */
const retiredIn = (file) => {
  const source = fs.readFileSync(file, 'utf-8');
  return RETIRED.filter((pattern) => {
    return pattern.test(source);
  }).map((pattern) => {
    return `${path.relative(ROOT, file)}: ${pattern}`;
  });
};

describe('console brand tokens', () => {
  const rules = readRules(APP_CSS);

  for (const selector of THEME_SELECTORS) {
    test(`every colour role of ${selector} is a naturali colour`, () => {
      const declarations = rules
        .filter((rule) => {
          return rule.selectors.includes(selector);
        })
        .reduce((merged, rule) => {
          return { ...merged, ...rule.declarations };
        }, {});
      const allowed = [...LIGHT_PAGE_ROLES, ...STATE_COLORS];
      const offPalette = ROLES.filter((role) => {
        return role in declarations;
      }).filter((role) => {
        const value = declarations[role].trim().toLowerCase();
        return (
          !/^var\(--naturali-[\w-]+\)$/.test(value) && !allowed.includes(value)
        );
      });
      assert.ok(declarations['--background'], `${selector} sets no roles`);
      assert.deepEqual(offPalette, []);
    });
  }

  test('the typefaces are the naturali tokens', () => {
    const css = fs.readFileSync(APP_CSS, 'utf-8');
    assert.match(css, /@import '\.\/naturali-tokens\.css';/);
    assert.match(css, /--font-sans:\s*var\(--naturali-font-text\)/);
    assert.match(css, /--font-heading:\s*var\(--naturali-font-headline\)/);
    assert.match(css, /--font-mono:\s*var\(--naturali-font-record\)/);
  });

  test('no retired colour, glow or typeface remains', () => {
    const files = [
      ...sourceFiles(path.join(APP, 'src')),
      path.join(APP, 'package.json'),
    ];
    const hits = files.flatMap((file) => {
      return retiredIn(file);
    });
    assert.deepEqual(hits, []);
  });
});
