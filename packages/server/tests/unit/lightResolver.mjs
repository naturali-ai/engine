// The resolver of the `light` Jest project. It backs `lightProject.mjs` at run
// time, where an import the source does not show would load the database.
import url from 'node:url';

import { isDatabaseModule } from './lightProject.mjs';

const REFUSED = url.fileURLToPath(
  new URL('databaseRefused.cjs', import.meta.url)
);

export const sync = (specifier, options) => {
  const file = options.defaultResolver(specifier, options);
  return isDatabaseModule({ specifier, file }) ? REFUSED : file;
};
