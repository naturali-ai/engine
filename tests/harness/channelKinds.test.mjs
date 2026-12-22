import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const REGISTRY = 'lib/channelRegistry.ts';
const srcDir = fileURLToPath(
  new URL('../../packages/server/src', import.meta.url)
);

/** The modules `CHANNEL_DEFINITIONS` lists, by the names it imports them as. */
const registeredNames = (registry) => {
  const list = registry.match(/CHANNEL_DEFINITIONS\b[^=]*= \[([^\]]*)\]/);
  assert.ok(list, 'channelRegistry.ts declares no CHANNEL_DEFINITIONS');
  return [...list[1].matchAll(/\w+/g)].map(([name]) => {
    return name;
  });
};

/** A module that exports a `ChannelDefinition`, with the kind it is of. */
const definitionIn = (source) => {
  const name = source.match(
    /export const (\w+)(?:: ChannelDefinition =|[\s\S]{0,400}?\): ChannelDefinition => \{)/
  )?.[1];
  const kind = source.match(/^\s*kind: '([a-z0-9_-]+)',/m)?.[1];
  return name && kind ? { name, kind } : null;
};

/**
 * What names a kind outside its own definition and the registry: every other
 * module reads a kind's definition, so adding one is that file and one line.
 */
const violations = (sources) => {
  const definitions = Object.entries(sources).flatMap(([file, source]) => {
    const found = definitionIn(source);
    return found ? [{ file, ...found }] : [];
  });
  const registered = registeredNames(sources[REGISTRY]);
  const problems = definitions.flatMap(({ file, name }) => {
    return registered.includes(name)
      ? []
      : [`${file}: ${name} is unregistered`];
  });
  for (const [file, source] of Object.entries(sources)) {
    if (
      file !== REGISTRY &&
      /: (readonly )?ChannelDefinition\[\] = \[/.test(source)
    ) {
      problems.push(`${file}: lists kinds`);
    }
    for (const definition of definitions) {
      if (file === REGISTRY || file === definition.file) continue;
      if (new RegExp(`import [^;]*\\b${definition.name}\\b`).test(source)) {
        problems.push(`${file}: imports ${definition.name}`);
      }
      if (new RegExp(`['"\`]${definition.kind}['"\`]`).test(source)) {
        problems.push(`${file}: names '${definition.kind}'`);
      }
    }
  }
  return problems;
};

const serverSources = () => {
  return Object.fromEntries(
    fs
      .readdirSync(srcDir, { recursive: true })
      .filter((file) => {
        return file.endsWith('.ts');
      })
      .map((file) => {
        const source = fs.readFileSync(path.join(srcDir, file), 'utf8');
        return [file, stripComments(source)];
      })
  );
};

describe('channel kinds', () => {
  test('only channelRegistry.ts lists them', () => {
    assert.deepEqual(violations(serverSources()), []);
  });

  const pigeon = `export const pigeon: ChannelDefinition = {\n  kind: 'pigeon',\n};`;
  const registry =
    'const CHANNEL_DEFINITIONS: readonly ChannelDefinition[] = [pigeon];';

  test('a kind and its registry line are enough', () => {
    assert.deepEqual(
      violations({ [REGISTRY]: registry, 'lib/pigeon.ts': pigeon }),
      []
    );
  });

  test('a branch, an import, a second list and an unregistered kind are caught', () => {
    assert.deepEqual(
      violations({
        [REGISTRY]:
          'const CHANNEL_DEFINITIONS: readonly ChannelDefinition[] = [];',
        'lib/pigeon.ts': pigeon,
        'lib/branch.ts': "if (channel.kind === 'pigeon') fly();",
        'lib/imports.ts': "import { pigeon } from './pigeon';",
        'lib/list.ts': 'const KINDS: ChannelDefinition[] = [];',
      }),
      [
        'lib/pigeon.ts: pigeon is unregistered',
        "lib/branch.ts: names 'pigeon'",
        'lib/imports.ts: imports pigeon',
        'lib/list.ts: lists kinds',
      ]
    );
  });
});
