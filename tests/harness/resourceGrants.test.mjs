import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

/** Source with comments dropped, so prose naming a symbol is not a hit. */
const code = (file) => {
  return stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8'));
};

/** The body of `export const <name> = {` up to its closing `}`. */
const registryBody = (file, name) => {
  const source = code(file);
  const start = source.indexOf(`export const ${name} = {`);
  return source.slice(start, source.indexOf('\n}', start));
};

const carriers = () => {
  return [
    ...registryBody(
      'lib/resourceGrantCarriers.ts',
      'RESOURCE_GRANT_PRINCIPALS'
    ).matchAll(/^ {2}(\w+): '\w+'/gm),
  ].map((match) => {
    return match[1];
  });
};

/**
 * How the registry says each carrier's grant is read: the policies its rows
 * carry, or `derived` from what its own configuration names.
 */
const grantSources = () => {
  const readings = registryBody(
    'lib/resourceGrantCarriers.ts',
    'RESOURCE_GRANT_READINGS'
  );
  return carriers().map((name) => {
    if (readings.includes(`\n  ${name}: acting('${name}'),`)) {
      return { name, source: 'policy_ids' };
    }
    const start = readings.indexOf(`\n  ${name}: {`);
    const entry = readings.slice(start, readings.indexOf('\n  },', start));
    assert.match(
      entry,
      /carrier: 'derived'/,
      `${name} neither reads its policy_ids nor declares a derived grant`
    );
    return { name, source: 'derived' };
  });
};

const serverFiles = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  });

/**
 * A resource's work runs under its own `policy_ids`, carried on every row, or
 * under a grant the registry declares derived from its configuration. Either
 * way every path starting its work goes through
 * `resourceWorkAuthority`, which checks what it starts against them.
 */
describe('resource grants', () => {
  test('every resource grant is a writer-rule carrier', () => {
    const rule = registryBody('lib/writerRule.ts', 'WRITER_RULE_CARRIERS');
    assert.ok(carriers().length > 0);
    for (const { name, source } of grantSources()) {
      const entry = rule.split(/\n {2}(?=\w+: \{)/).find((candidate) => {
        return candidate.startsWith(`${name}: {`);
      });
      assert.ok(entry, `${name} is not in WRITER_RULE_CARRIERS`);
      if (source === 'derived') {
        assert.doesNotMatch(
          entry,
          /policies/,
          `${name} derives its grant, so it carries no policies`
        );
        continue;
      }
      assert.match(
        entry,
        new RegExp(`policies: '${name}'`),
        `${name} must carry its own policies`
      );
      assert.match(
        entry,
        /policiesRequired:/,
        `${name} must refuse a write without policy_ids`
      );
    }
  });

  test('every resource grant has a work site', () => {
    const sites = serverFiles.map(code).join('\n');
    for (const name of carriers()) {
      assert.match(
        sites,
        new RegExp(`resourceWorkAuthority\\(\\{\\s*carrier: '${name}'`),
        `no work of a ${name} runs under resourceWorkAuthority`
      );
    }
  });

  test('a resource acting on its own holds a resource grant, never a holder of its own', () => {
    const source = code('lib/workAuthority.ts');
    const start = source.indexOf('export type AuthorityGrant =');
    const union = source.slice(start, source.indexOf(';\n', start));
    const holders = [...union.matchAll(/holder: '(\w+)'/g)].map((match) => {
      return match[1];
    });
    assert.deepEqual(holders, ['user', 'resource']);
  });

  test('only resourceWorkAuthority builds a resource authority', () => {
    const callers = serverFiles.filter((entry) => {
      return (
        !['lib/workAuthority.ts', 'lib/resourceWork.ts'].includes(entry) &&
        /\bresourceGrantAuthority\b/.test(code(entry))
      );
    });
    assert.deepEqual(callers, []);
  });
});

describe('derived grants', () => {
  test('a grant is derived only through the registry', () => {
    const derived = grantSources().flatMap(({ name, source }) => {
      return source === 'derived' ? [name] : [];
    });
    const source = code('lib/resourceGrants.ts');
    const table = source.match(
      /const \w+: Record<\s*DerivedGrantCarrier,[\s\S]*?= \{\n([\s\S]*?)\n\};/
    );
    assert.ok(table, 'no Record<DerivedGrantCarrier, …> in resourceGrants.ts');
    const readers = [...table[1].matchAll(/^ {2}(\w+): (\w+),$/gm)];
    assert.deepEqual(
      readers.map((reader) => {
        return reader[1];
      }),
      derived
    );
    for (const [, , reader] of readers) {
      const importers = serverFiles.filter((entry) => {
        return (
          new RegExp(`\\b${reader}\\b`).test(code(entry)) &&
          !new RegExp(`export const ${reader}\\b`).test(code(entry))
        );
      });
      assert.deepEqual(importers, ['lib/resourceGrants.ts']);
    }
    const builders = serverFiles.filter((entry) => {
      return /\w+GrantDocument = /.test(code(entry));
    });
    assert.equal(builders.length, readers.length + 1);
  });

  test('iam.md §Derived grants lists every one', () => {
    const doc = fs.readFileSync(
      path.join(repoRoot, 'packages/website/docs/modules/iam.md'),
      'utf-8'
    );
    const start = doc.indexOf('\n### Derived grants\n');
    assert.notEqual(start, -1);
    const section = doc.slice(start, doc.indexOf('\n### ', start + 1));
    const documented = [
      ...section.matchAll(/^\| \[[^\]]+\]\(\.\/([\w-]+)\.md/gm),
    ].map((match) => {
      return match[1];
    });
    const derived = grantSources().flatMap(({ name, source }) => {
      return source === 'derived' ? [name] : [];
    });
    assert.deepEqual(documented, derived);
  });
});
