import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const specDir = path.join(repoRoot, 'packages/server/src/rest/openapi/v1');
const { load } = createRequire(
  path.join(repoRoot, 'packages/server/package.json')
)('js-yaml');

/** Every `description` string in the spec, with its JSON path. */
const descriptions = (node, at = '$') => {
  if (Array.isArray(node)) {
    return node.flatMap((item, i) => {
      return descriptions(item, `${at}[${i}]`);
    });
  }
  if (!node || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([key, value]) => {
    const here = `${at}.${key}`;
    if (key === 'description' && typeof value === 'string') {
      return [{ at: here, text: value }];
    }
    return descriptions(value, here);
  });
};

/** Words a description uses as an action class name. */
const namedClasses = (text) => {
  const names = [];
  for (const match of text.matchAll(/\b[A-Z](?:\/[A-Z])+\b/g)) {
    names.push(...match[0].split('/'));
  }
  for (const match of text.matchAll(/\bclass(?:es)?\s+([A-Z])\b/g)) {
    names.push(match[1]);
  }
  for (const match of text.matchAll(/\bfail-closed\s+`?([A-Za-z_]+)`?/g)) {
    names.push(match[1]);
  }
  return names;
};

/** `<path>: <name>` for each class a description names outside `classes`. */
const unknownClasses = ({ spec, classes }) => {
  const offenders = [];
  for (const { at, text } of descriptions(spec)) {
    for (const name of namedClasses(text)) {
      if (!classes.includes(name)) offenders.push(`${at}: ${name}`);
    }
  }
  return offenders;
};

const readSpec = (file) => {
  return load(fs.readFileSync(path.join(specDir, file), 'utf-8'));
};

/** `<file> <path>: <name>` for each class a spec file names outside `classes`. */
const unknownClassesIn = ({ file, classes }) => {
  return unknownClasses({ spec: readSpec(file), classes }).map((entry) => {
    return `${file} ${entry}`;
  });
};

describe('spec class names', () => {
  const classes =
    readSpec('guardrails.yaml').components.schemas.GuardrailActionClass.enum;
  const specFiles = fs.readdirSync(specDir).filter((file) => {
    return file.endsWith('.yaml');
  });

  test('a letter list, a lettered class or a fail-closed class is read', () => {
    assert.deepEqual(namedClasses('an action class (A/B/C/D)'), [
      'A',
      'B',
      'C',
      'D',
    ]);
    assert.deepEqual(namedClasses('null (fail-closed C)'), ['C']);
    assert.deepEqual(namedClasses('resolves to class B'), ['B']);
    assert.deepEqual(namedClasses('(fail-closed `require_decision`)'), [
      'require_decision',
    ]);
  });

  test('every class a description names is a `default_class` value', () => {
    const offenders = specFiles.flatMap((file) => {
      return unknownClassesIn({ file, classes });
    });
    assert.deepEqual(offenders, []);
  });
});
