import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { mountedRoutes } from './iamRouteChecks.mjs';

/**
 * A body's `system_tags` is the operator's, read through `readBodySystemTags`
 * (`rest/v1/tagRoutes.ts`): every operation whose request body declares it
 * reads it there, and every tagged resource's create and update declare it.
 * No tool offers it: any value is refused to a credential that is not
 * unrestricted.
 */

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const specDir = path.join(repoRoot, 'packages/server/src/rest/openapi/v1');
const { load } = createRequire(
  path.join(repoRoot, 'packages/server/package.json')
)('js-yaml');

const WRITE_METHODS = ['post', 'put', 'patch'];

/**
 * Tagged resources whose create and update body does not take `system_tags`;
 * the operator stamps them through their `system-tags` sub-resource only.
 */
const STAMPED_BY_SUB_RESOURCE_ONLY = new Set([
  '/api/v1/tasks',
  '/api/v1/workflows',
]);

const requestSchema = (spec, operation) => {
  const schema =
    operation.requestBody?.content?.['application/json']?.schema ?? {};
  const ref = schema.$ref;
  if (!ref?.startsWith('#/components/schemas/')) return schema;
  return spec.components.schemas[ref.split('/').pop()];
};

/** A `system_tags` property the operator writes, not a filter on the bag. */
const isOperatorWrite = (property) => {
  return [property, ...(property?.allOf ?? [])].some((schema) => {
    return schema?.$ref?.endsWith('/SystemTagWrite') === true;
  });
};

/** `method path` → whether its JSON request body takes the operator's `system_tags`. */
const writeOperations = () => {
  const operations = new Map();
  for (const file of fs.readdirSync(specDir)) {
    if (!file.endsWith('.yaml')) continue;
    const spec = load(fs.readFileSync(path.join(specDir, file), 'utf-8'));
    for (const [route, item] of Object.entries(spec.paths ?? {})) {
      for (const method of WRITE_METHODS) {
        if (!item[method]) continue;
        const schema = requestSchema(spec, item[method]);
        operations.set(
          `${method} ${route}`,
          isOperatorWrite(schema.properties?.system_tags)
        );
      }
    }
  }
  return operations;
};

/** The collection path of every resource mounting a `tags` sub-resource. */
const taggedCollections = (routes) => {
  return [
    ...new Set(
      routes
        .map(({ key }) => {
          return /^put (.+)\/\{[a-z_]+\}\/tags$/.exec(key)?.[1];
        })
        .filter(Boolean)
    ),
  ];
};

test('every operation declaring a body system_tags reads it through readBodySystemTags', () => {
  const operations = writeOperations();
  const bypassing = mountedRoutes()
    .filter(({ key }) => {
      return operations.get(key) === true;
    })
    .filter(({ nodes }) => {
      return !nodes.some((node) => {
        return /\breadBodySystemTags\(/.test(node.getText());
      });
    })
    .map(({ key }) => {
      return key;
    });
  assert.deepEqual(bypassing, []);
});

/** Every property a request can carry, inline or in a component, by its path in the spec. */
const requestProperties = (node, at) => {
  if (typeof node !== 'object' || node === null) return [];
  const own = Object.entries(node.properties ?? {}).map(([name, property]) => {
    return { at: `${at}.${name}`, property };
  });
  return [
    ...own,
    ...Object.entries(node).flatMap(([key, value]) => {
      return requestProperties(value, `${at}.${key}`);
    }),
  ];
};

test('every field only an unrestricted credential may send is kept out of the tools', () => {
  const operatorOnly = fs
    .readdirSync(specDir)
    .filter((file) => {
      return file.endsWith('.yaml');
    })
    .flatMap((file) => {
      const text = fs.readFileSync(path.join(specDir, file), 'utf-8');
      return requestProperties(load(text), file);
    })
    .filter(({ property }) => {
      return (
        isOperatorWrite(property) ||
        /unrestricted credential only/i.test(property?.description ?? '')
      );
    });
  assert.ok(operatorOnly.length > 0);
  const offered = operatorOnly
    .filter(({ property }) => {
      return property['x-naturali-engine-tool-unsupported'] !== true;
    })
    .map(({ at }) => {
      return at;
    });
  assert.deepEqual(offered, []);
});

test("every tagged resource's create and update declare a body system_tags", () => {
  const operations = writeOperations();
  const routes = mountedRoutes();
  const missing = [];
  for (const collection of taggedCollections(routes)) {
    if (STAMPED_BY_SUB_RESOURCE_ONLY.has(collection)) continue;
    const writes = [...operations.keys()].filter((key) => {
      const [method, route] = key.split(' ');
      if (method === 'post') return route === collection;
      return new RegExp(
        `^${collection.replace(/[{}]/g, '\\$&')}/\\{[a-z_]+\\}$`
      ).test(route);
    });
    assert.ok(writes.length > 0, `${collection} has no create or update`);
    missing.push(
      ...writes.filter((key) => {
        return !operations.get(key);
      })
    );
  }
  assert.deepEqual(missing, []);
});

test('the resources stamped by their sub-resource only are tagged resources', () => {
  const collections = new Set(taggedCollections(mountedRoutes()));
  const stale = [...STAMPED_BY_SUB_RESOURCE_ONLY].filter((collection) => {
    return !collections.has(collection);
  });
  assert.deepEqual(stale, []);
});
