import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { createClient } from '@hey-api/openapi-ts';

import config from '../../packages/sdk/openapi-ts.config.ts';
import { mergedRestSpec } from '../../packages/sdk/scripts/mergedSpec.ts';
import { REST_PATH_PREFIX } from '../../packages/server/src/lib/servedRoutePrefix.ts';
import { parseDiagnostics, tscPath } from './tutorialSdkTabs.mjs';

/**
 * Every list response of `@naturali/engine-sdk` types its `data` items, so a
 * `.map` or `.find` callback reads the item without the caller annotating it.
 */

const SERVER = new URL('../../packages/server/', import.meta.url);
const SPEC_DIR = new URL('src/rest/openapi/v1/', SERVER);
const PAGE_REF = /#\/components\/schemas\/Page$/;
const METHODS = ['get', 'put', 'post', 'delete', 'patch'];

const composesPage = (schema) => {
  return (schema?.allOf ?? []).some((member) => {
    return PAGE_REF.test(member.$ref ?? '');
  });
};

/**
 * Every list the spec files declare as written: each schema composing `Page`,
 * `{ schema }`, and each REST operation whose inline `200` does, `{ operation }`.
 */
const declaredLists = () => {
  const { load } = createRequire(new URL('package.json', SERVER))('js-yaml');
  return fs
    .readdirSync(SPEC_DIR)
    .filter((file) => {
      return file.endsWith('.yaml');
    })
    .flatMap((file) => {
      const spec = load(fs.readFileSync(new URL(file, SPEC_DIR), 'utf8'));
      const schemas = Object.entries(spec.components?.schemas ?? {})
        .filter(([, schema]) => {
          return composesPage(schema);
        })
        .map(([schema]) => {
          return { schema };
        });
      const operations = Object.entries(spec.paths ?? {})
        .filter(([specPath]) => {
          return specPath.startsWith(REST_PATH_PREFIX);
        })
        .flatMap(([, item]) => {
          return METHODS.map((method) => {
            return item[method];
          });
        })
        .filter((operation) => {
          return composesPage(
            operation?.responses?.['200']?.content?.['application/json']?.schema
          );
        })
        .map((operation) => {
          return { operation: operation.operationId };
        });
      return [...schemas, ...operations];
    });
};

/** The generated type of a list, or `undefined` when the file has none. */
const listType = (args) => {
  const { list, names } = args;
  if (list.schema) {
    return names.has(list.schema) ? list.schema : undefined;
  }
  const name = names.get(`${list.operation.toLowerCase()}responses`);
  return name && `${name}[200]`;
};

/** One probe per list: its `data[0]` and its `.map` / `.find` callback items are not `unknown`. */
const probe = (args) => {
  return [
    'type IsUnknown<T> = unknown extends T ? true : false;',
    ...args.types.flatMap(({ label, type }) => {
      return [
        `import type { ${type.replace('[200]', '')} } from './types.gen';`,
        `export const list_${label} = (page: ${type}) => {`,
        '  const first: IsUnknown<(typeof page.data)[0]> = false;',
        '  const mapped = page.data.map((item) => { const typed: IsUnknown<typeof item> = false; return typed; });',
        '  const found = page.data.find((item) => { const typed: IsUnknown<typeof item> = false; return typed; });',
        '  return [first, mapped, found];',
        '};',
      ];
    }),
  ].join('\n');
};

const typecheck = (args) => {
  fs.writeFileSync(path.join(args.dir, 'probe.ts'), args.source);
  fs.writeFileSync(
    path.join(args.dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        target: 'es2024',
        module: 'esnext',
        moduleResolution: 'bundler',
        skipLibCheck: true,
        types: [],
      },
      files: ['probe.ts'],
    })
  );
  const run = spawnSync(
    process.execPath,
    [tscPath(), '-p', 'tsconfig.json', '--pretty', 'false'],
    { cwd: args.dir, encoding: 'utf8' }
  );
  const output = `${run.stdout}${run.stderr}`;
  const diagnostics = parseDiagnostics(output);
  if (run.status !== 0 && diagnostics.length === 0) {
    throw new Error(`tsc failed: ${output}${run.error ?? ''}`);
  }
  const lines = args.source.split('\n');
  return diagnostics.map((diagnostic) => {
    const owner = lines.slice(0, diagnostic.line).findLast((line) => {
      return line.startsWith('export const list_');
    });
    return `${owner?.split(' ')[2].slice('list_'.length) ?? diagnostic.file}: ${diagnostic.code} ${diagnostic.message}`;
  });
};

describe('SDK list responses', () => {
  test("every list's items are typed", async () => {
    const lists = declaredLists();
    assert.ok(lists.length > 0, 'no list found');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-list-items-'));
    try {
      await createClient({
        ...(await config),
        input: structuredClone(mergedRestSpec().spec),
        output: { path: dir },
        logs: { level: 'silent' },
      });
      const source = fs.readFileSync(path.join(dir, 'types.gen.ts'), 'utf8');
      const names = new Map(
        [...source.matchAll(/^export type (\w+) = /gm)].map(([, name]) => {
          return [name.toLowerCase(), name];
        })
      );
      const exact = new Set(names.values());
      const types = lists.map((list) => {
        return {
          label: list.schema ?? list.operation,
          type: listType({ list, names: list.schema ? exact : names }),
        };
      });
      assert.deepEqual(
        types.filter(({ type }) => {
          return !type;
        }),
        [],
        'lists with no generated type'
      );
      assert.deepEqual(typecheck({ dir, source: probe({ types }) }), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
