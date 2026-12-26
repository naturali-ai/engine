/**
 * Makes every root-relative link in the built Markdown absolute under the
 * site: `](/docs/x)` → `](https://naturali.ai/engine/docs/x)`. A link to a file
 * under `packages/` goes to the release (`pinToRelease`).
 *
 * The site is served under `BASE_URL`. Docusaurus prefixes the base onto the
 * links it renders as HTML, but the Markdown twins, `404.md`, the standalone
 * page twins and `llms-full.txt` carry the doc sources verbatim, so a link
 * such as `](/docs/modules/iam)` resolves against the naturali origin. It runs
 * over the emitted files after `advertise-markdown-twins`, the one point every
 * writer of a Markdown surface (the llms plugin, `generatePageTwins`,
 * `generateAgentSurfaces`, the redirect twins) has passed.
 *
 * Run with: pnpm tsx scripts/markdownLinks.ts [buildDir]
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as url from 'node:url';

import { BASE_URL, SITE_ORIGIN } from '../src/data/site';
import { pinToRelease } from './releasedLinks';

const __filename = url.fileURLToPath(import.meta.url);

const ROOT_RELATIVE_LINK = /\]\(\/(?!\/)([^)\s]*)/g;

const BASE_SEGMENT = BASE_URL.slice(1);

/** The site-absolute URL of a root-relative path, under the base once. */
const absoluteUrlOf = (args: { pathname: string }): string => {
  const { pathname } = args;
  return pathname.startsWith(BASE_SEGMENT) || `${pathname}/` === BASE_SEGMENT
    ? `${SITE_ORIGIN}/${pathname}`
    : `${SITE_ORIGIN}${BASE_URL}${pathname}`;
};

export const absoluteMarkdownLinks = (args: { markdown: string }): string => {
  return args.markdown.replace(ROOT_RELATIVE_LINK, (_match, pathname) => {
    return `](${absoluteUrlOf({ pathname })}`;
  });
};

/** Root-relative link targets that resolve outside the site's base. */
export const linksOutsideBase = (args: { markdown: string }): string[] => {
  return [...args.markdown.matchAll(ROOT_RELATIVE_LINK)]
    .map((match) => {
      return `/${match[1]}`;
    })
    .filter((target) => {
      return !target.startsWith(BASE_URL);
    });
};

/** Every Markdown surface in the build: the `.md` twins and `llms*.txt`. */
export const markdownSurfacesIn = (args: { outDir: string }): string[] => {
  const walk = (current: string): string[] => {
    return fs.readdirSync(current, { withFileTypes: true }).flatMap((entry) => {
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) return walk(absolute);
      return entry.name.endsWith('.md') || /^llms.*\.txt$/.test(entry.name)
        ? [path.relative(args.outDir, absolute)]
        : [];
    });
  };

  return walk(args.outDir).sort();
};

export const absoluteMarkdownLinksInBuild = (args: {
  outDir: string;
}): { rewritten: number } => {
  let rewritten = 0;

  for (const relativePath of markdownSurfacesIn({ outDir: args.outDir })) {
    const absolute = path.join(args.outDir, relativePath);
    const markdown = fs.readFileSync(absolute, 'utf-8');
    const next = pinToRelease({
      markdown: absoluteMarkdownLinks({ markdown }),
    });
    if (next === markdown) continue;

    fs.writeFileSync(absolute, next, 'utf-8');
    rewritten += 1;
  }

  return { rewritten };
};

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename)
) {
  const outDir = path.resolve(
    path.dirname(__filename),
    '..',
    process.argv[2] ?? 'build'
  );

  if (!fs.existsSync(outDir)) {
    throw new Error(
      `Build directory not found: ${outDir}. Run "docusaurus build" first.`
    );
  }

  const { rewritten } = absoluteMarkdownLinksInBuild({ outDir });

  process.stdout.write(
    `[markdown-links] rewrote the links of ${rewritten} Markdown files\n`
  );
}
