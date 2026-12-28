import { createRequire } from 'node:module';

/**
 * TypeScript 7, which the packages compile with. Resolved from one of them: the
 * root's own copy is the 6 that `typescript-eslint` and the SDK generator read.
 */
const requireFromServer = createRequire(
  new URL('../../packages/server/package.json', import.meta.url)
);

/** The syntax tree's node kinds, guards and scanner. */
export const ts = requireFromServer('typescript/ast');

let api;

const theApi = () => {
  api ??= new (requireFromServer('typescript/sync').API)();
  return api;
};

/** The syntax tree of `source`, named `file`. */
export const parseSource = ({ file, source }) => {
  return theApi().createSourceFile(file, source).sourceFile;
};

/** The program and the type checker of the project `tsconfig` configures. */
export const openProject = (tsconfig) => {
  const snapshot = theApi().createSnapshot({ openProjects: [tsconfig] });
  const { program, checker } = snapshot.getConfiguredProject(tsconfig);
  return { program, checker };
};
