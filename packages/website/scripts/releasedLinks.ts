import * as fs from 'node:fs';
import * as path from 'node:path';

const LERNA = path.resolve(__dirname, '../../../lerna.json');

/**
 * The site shows the released version, and `main` runs ahead of it: a link to
 * a file of a package goes to the release.
 */
export const pinToRelease = (args: { markdown: string }): string => {
  const { version } = JSON.parse(fs.readFileSync(LERNA, 'utf-8'));
  return args.markdown.replaceAll(
    /(naturali-ai\/engine\/(?:tree|blob))\/main\/packages\//g,
    `$1/v${version}/packages/`
  );
};
