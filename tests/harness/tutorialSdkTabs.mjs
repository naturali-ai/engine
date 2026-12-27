// Typechecks the SDK tabs of tutorial pages against the SDK's types.
//
// A page's SDK tabs are one module, in page order: each tab opens a block
// nested in the one before, so a tab sees every name an earlier tab declares
// and may declare one again; imports lift to the top. Tabs show the happy
// path, so `strictNullChecks` is off: a tab may read `data` unchecked.
// A field the API spec declares on a schema the SDK's type omits is the SDK's
// gap, not the tab's: the SDK generator drops a free-form object property of a
// schema that refers to a `readOnly` one.
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { tutorialFences } from './tutorialFences.mjs';

const SDK = fileURLToPath(new URL('../../packages/sdk/', import.meta.url));
const SDK_ENTRY = path.join(SDK, 'src/index.ts');
const SDK_GENERATED = path.join(SDK, 'src/generated/index.ts');
const SERVER = fileURLToPath(
  new URL('../../packages/server/', import.meta.url)
);
const SPEC_DIR = path.join(SERVER, 'src/rest/openapi/v1');
const MISSING_PROPERTY = /^Property '(\w+)' does not exist on type '(\w+)'\.$/;

/** One import statement, which never carries a `;` before its end. */
const IMPORT = /^import\b[^;]*;[^\S\n]*$/gm;
const NAMED_IMPORT =
  /^import\s*\{([^}]*)\}\s*from\s*(['"][^'"]+['"]);[^\S\n]*$/;

const COMPILER_OPTIONS = {
  strict: true,
  strictNullChecks: false,
  noEmit: true,
  target: 'es2024',
  module: 'esnext',
  moduleResolution: 'bundler',
  skipLibCheck: true,
  types: ['node'],
  typeRoots: [path.join(SDK, 'node_modules/@types')],
  paths: { '@naturali/engine-sdk': [SDK_ENTRY] },
};

let specProperties;

const propertiesOf = (schema) => {
  return [schema, ...(schema.allOf ?? [])].flatMap((part) => {
    return Object.keys(part.properties ?? {});
  });
};

/** Schema name → the property names the v1 specs declare on it. */
const declaredProperties = () => {
  if (specProperties) return specProperties;
  const { load } = createRequire(path.join(SERVER, 'package.json'))('js-yaml');
  specProperties = new Map();
  const files = readdirSync(SPEC_DIR).filter((file) => {
    return file.endsWith('.yaml');
  });
  for (const file of files) {
    const spec = load(readFileSync(path.join(SPEC_DIR, file), 'utf8'));
    const schemas = Object.entries(spec.components?.schemas ?? {});
    for (const [name, schema] of schemas) {
      const names = specProperties.get(name) ?? new Set();
      for (const property of propertiesOf(schema)) names.add(property);
      specProperties.set(name, names);
    }
  }
  return specProperties;
};

/** A missing property the spec declares on that schema: the SDK's gap. */
const isSdkGap = (diagnostic) => {
  if (diagnostic.code !== 'TS2339') return false;
  const match = diagnostic.message.match(MISSING_PROPERTY);
  return Boolean(match && declaredProperties().get(match[2])?.has(match[1]));
};

/** Named imports merged per module, so two tabs may import one name. */
const mergeImports = (statements) => {
  const named = new Map();
  const other = new Set();
  for (const statement of statements) {
    const match = statement.replace(/\s+/g, ' ').match(NAMED_IMPORT);
    if (!match) {
      other.add(statement);
      continue;
    }
    const names = named.get(match[2]) ?? new Set();
    for (const name of match[1].split(',')) {
      if (name.trim()) names.add(name.trim());
    }
    named.set(match[2], names);
  }
  return [
    ...[...named].map(([from, names]) => {
      return `import { ${[...names].join(', ')} } from ${from};`;
    }),
    ...other,
  ];
};

/**
 * The module of a page's SDK tabs, and `lineOf[i]`: the 1-based page line of
 * its line `i + 1`, or `null` for a line the page has no counterpart of.
 */
export const sdkTabModule = (args) => {
  const tabs = tutorialFences({ markdown: args.markdown }).filter((fence) => {
    return fence.tab === 'sdk';
  });
  const imports = [];
  const body = [];
  const bodyLineOf = [];
  for (const tab of tabs) {
    const source = tab.body.join('\n').replace(IMPORT, (statement) => {
      imports.push(statement);
      return statement.replace(/[^\n]/g, '');
    });
    body.push('{');
    bodyLineOf.push(null);
    for (const [k, line] of source.split('\n').entries()) {
      body.push(line);
      bodyLineOf.push(tab.start + 2 + k);
    }
  }
  const head = mergeImports(imports);
  const lines = [...head, ...body, '}'.repeat(tabs.length), 'export {};'];
  return {
    source: lines.join('\n'),
    lineOf: [...Array(head.length).fill(null), ...bodyLineOf, null, null],
    tabs: tabs.length,
  };
};

export const tscPath = () => {
  const requireFromSdk = createRequire(path.join(SDK, 'package.json'));
  const pkg = requireFromSdk.resolve('typescript/package.json');
  return path.join(path.dirname(pkg), 'bin/tsc');
};

/** `file(line,col): error TSnnnn: message`, with its indented detail lines. */
export const parseDiagnostics = (output) => {
  const diagnostics = [];
  for (const line of output.split('\n')) {
    const head = line.match(/^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/);
    if (head) {
      diagnostics.push({
        file: head[1],
        line: Number(head[2]),
        code: head[3],
        message: head[4],
      });
    } else if (/^\s/.test(line) && diagnostics.length > 0) {
      diagnostics.at(-1).message += ` ${line.trim()}`;
    }
  }
  return diagnostics;
};

/**
 * Every SDK-tab type error of `pages` (`[{ name, markdown }]`), each
 * `{ page, line, code, message }` with the page's 1-based line.
 */
export const checkSdkTabs = (args) => {
  if (!existsSync(SDK_GENERATED)) {
    throw new Error(
      'The SDK is not generated: pnpm --filter @naturali/engine-sdk generate'
    );
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'naturali-engine-sdk-tabs-'));
  try {
    const modules = new Map();
    for (const [index, page] of args.pages.entries()) {
      const module = sdkTabModule({ markdown: page.markdown });
      if (module.tabs === 0) continue;
      const file = `page${index}.ts`;
      writeFileSync(path.join(dir, file), module.source);
      modules.set(file, { page: page.name, lineOf: module.lineOf });
    }
    if (modules.size === 0) return [];
    writeFileSync(
      path.join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: COMPILER_OPTIONS,
        files: [...modules.keys()],
      })
    );
    const run = spawnSync(
      process.execPath,
      [tscPath(), '-p', 'tsconfig.json', '--pretty', 'false'],
      { cwd: dir, encoding: 'utf8' }
    );
    const diagnostics = parseDiagnostics(`${run.stdout}${run.stderr}`);
    if (run.status !== 0 && diagnostics.length === 0) {
      throw new Error(
        `tsc failed: ${run.stdout}${run.stderr}${run.error ?? ''}`
      );
    }
    // The SDK's own sources typecheck under its own config, not these options.
    return diagnostics.flatMap((d) => {
      const module = modules.get(d.file);
      if (!module || isSdkGap(d)) return [];
      return [
        {
          page: module.page,
          line: module.lineOf[d.line - 1],
          code: d.code,
          message: d.message,
        },
      ];
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
