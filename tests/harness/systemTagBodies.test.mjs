import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { parse } from './sourceBindings.mjs';
import { ts } from './typescript.mjs';

/**
 * A tagged resource's create and update bodies take the operator's
 * `system_tags` as its `system-tags` routes do: every write body that carries
 * `tags` on a system-tagged type declares `system_tags` as a `SystemTagWrite`,
 * and the handler of each body declaring one reads it through
 * `readBodySystemTags`, the gate and the prefix rules.
 */

const serverRoot = fileURLToPath(
  new URL('../../packages/server', import.meta.url)
);
const { load } = createRequire(path.join(serverRoot, 'package.json'))(
  'js-yaml'
);
const specDir = path.join(serverRoot, 'src/rest/openapi/v1');
const routesDir = path.join(serverRoot, 'src/rest/v1');
const WRITE_METHODS = new Set(['post', 'put', 'patch']);
const SYSTEM_TAG_WRITE = './tags.yaml#/components/schemas/SystemTagWrite';

const specs = new Map(
  fs
    .readdirSync(specDir)
    .filter((file) => {
      return file.endsWith('.yaml');
    })
    .map((file) => {
      return [file, load(fs.readFileSync(path.join(specDir, file), 'utf8'))];
    })
);

const resolveRef = (file, schema) => {
  if (!schema?.$ref) return { file, schema };
  const [target, pointer] = schema.$ref.split('#');
  const nextFile = target ? path.basename(target) : file;
  let node = specs.get(nextFile);
  for (const key of pointer.split('/').slice(1)) node = node?.[key];
  return resolveRef(nextFile, node);
};

/** The properties a request schema declares, through `$ref` and `allOf`. */
const bodyProperties = (file, schema) => {
  const resolved = resolveRef(file, schema);
  const own = { ...(resolved.schema?.properties ?? {}) };
  for (const part of resolved.schema?.allOf ?? []) {
    Object.assign(own, bodyProperties(resolved.file, part));
  }
  return own;
};

/** The SRN types `srnRegistry.ts` marks `tagged`. */
const taggedTypes = () => {
  const source = fs.readFileSync(
    path.join(serverRoot, 'src/lib/srnRegistry.ts'),
    'utf8'
  );
  return new Set(
    [
      ...source.matchAll(/^ {2}([a-z_]+): (?:flat|def)\([^)]*tagged: true/gms),
    ].map(([, type]) => {
      return type;
    })
  );
};

const writeOperations = () => {
  return [...specs].flatMap(([file, spec]) => {
    return Object.entries(spec?.paths ?? {}).flatMap(([route, item]) => {
      return Object.entries(item ?? {})
        .filter(([method]) => {
          return WRITE_METHODS.has(method);
        })
        .map(([method, op]) => {
          const schema = op.requestBody?.content?.['application/json']?.schema;
          return {
            file,
            route,
            method,
            op,
            properties: schema ? bodyProperties(file, schema) : {},
          };
        });
    });
  });
};

const writesSystemTags = (property) => {
  return property?.allOf?.some((part) => {
    return part.$ref === SYSTEM_TAG_WRITE;
  });
};

/** `/api/v1/actors/{actor_id}` → `/actors/:actor_id`. */
const routerPath = (route) => {
  return route.replace(/^\/api\/v1/, '').replace(/\{(\w+)\}/g, ':$1');
};

/** The source text of each `<router>.<method>('<path>', …)` registration. */
const registrations = () => {
  const found = new Map();
  for (const name of fs.readdirSync(routesDir)) {
    if (!name.endsWith('.ts')) continue;
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        WRITE_METHODS.has(node.expression.name.text) &&
        node.arguments[0] &&
        ts.isStringLiteralLikeNode(node.arguments[0])
      ) {
        found.set(
          `${node.expression.name.text} ${node.arguments[0].text}`,
          node.getText()
        );
      }
      node.forEachChild(visit);
    };
    visit(parse(path.join(routesDir, name)));
  }
  return found;
};

test('every write body carrying tags on a tagged type declares system_tags', () => {
  const tagged = taggedTypes();
  assert.ok(tagged.has('actor') && tagged.has('collection_item'));
  const missing = writeOperations()
    .filter(({ op, properties }) => {
      return (
        tagged.has(op['x-iam-resource-type']) &&
        'tags' in properties &&
        !/:Search/.test(op['x-iam-action'] ?? '')
      );
    })
    .filter(({ properties }) => {
      return !writesSystemTags(properties.system_tags);
    })
    .map(({ method, route }) => {
      return `${method.toUpperCase()} ${route}`;
    });
  assert.deepEqual(missing, []);
});

test('every handler of a body declaring system_tags reads it through readBodySystemTags', () => {
  const routes = registrations();
  const declaring = writeOperations().filter(({ properties }) => {
    return writesSystemTags(properties.system_tags);
  });
  assert.ok(declaring.length > 0);
  const unread = declaring
    .filter(({ method, route }) => {
      const source = routes.get(`${method} ${routerPath(route)}`);
      return !source?.includes('readBodySystemTags');
    })
    .map(({ method, route }) => {
      return `${method.toUpperCase()} ${route}`;
    });
  assert.deepEqual(unread, []);
});
