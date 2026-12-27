import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import { createClient } from '@hey-api/openapi-ts';

import config from '../../packages/sdk/openapi-ts.config.ts';
import { mergedRestSpec } from '../../packages/sdk/scripts/mergedSpec.ts';
import { parseSource, ts } from './typescript.mjs';

/**
 * `@naturali/engine-sdk` types every v1 schema with every property the spec
 * declares, so an SDK user reads each field the API returns.
 */

const { spec } = mergedRestSpec();

const generateTypes = async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sdk-types-'));
  await createClient({
    ...(await config),
    input: structuredClone(spec),
    output: { path: dir },
    logs: { level: 'silent' },
  });
  try {
    return fs.readFileSync(path.join(dir, 'types.gen.ts'), 'utf8');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

/** The property names a type node carries, through unions, intersections and local aliases. */
const nodeProperties = (args) => {
  const { node, aliases } = args;
  if (ts.isTypeLiteralNode(node)) {
    return node.members
      .filter((member) => {
        return ts.isPropertySignatureDeclaration(member);
      })
      .map((member) => {
        return member.name.text;
      });
  }
  if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
    return node.types.flatMap((member) => {
      return nodeProperties({ node: member, aliases });
    });
  }
  if (ts.isParenthesizedTypeNode(node)) {
    return nodeProperties({ node: node.type, aliases });
  }
  const alias = ts.isTypeReferenceNode(node)
    ? aliases.get(node.typeName.text)
    : undefined;
  return alias ? nodeProperties({ node: alias, aliases }) : [];
};

/** The property names of each type alias in the generated file. */
const generatedProperties = (args) => {
  const tree = parseSource({
    file: 'types.gen.ts',
    source: args.source,
  });
  const aliases = new Map(
    tree.statements
      .filter((statement) => {
        return ts.isTypeAliasDeclaration(statement);
      })
      .map((statement) => {
        return [statement.name.text, statement.type];
      })
  );
  return new Map(
    [...aliases].map(([name, node]) => {
      return [name, new Set(nodeProperties({ node, aliases }))];
    })
  );
};

/** The property names a schema declares itself, on its `properties` or an inline `allOf` member's. */
const declaredProperties = (schema) => {
  return [schema, ...(schema.allOf ?? [])].flatMap((member) => {
    return Object.keys(member.properties ?? {});
  });
};

/** `Schema.property` for each declared property its SDK type lacks. */
const missingProperties = (args) => {
  const declared = declaredProperties(args.schema);
  if (declared.length === 0) {
    return [];
  }
  const typed = args.generated.get(args.name);
  if (!typed) {
    return [`${args.name} (no type)`];
  }
  return declared
    .filter((property) => {
      return !typed.has(property);
    })
    .map((property) => {
      return `${args.name}.${property}`;
    });
};

describe('SDK schema types', () => {
  test('every property a v1 schema declares is on its SDK type', async () => {
    const generated = generatedProperties({ source: await generateTypes() });
    const missing = Object.entries(spec.components.schemas).flatMap(
      ([name, schema]) => {
        return missingProperties({ name, schema, generated });
      }
    );
    assert.deepEqual(missing, []);
  });
});
