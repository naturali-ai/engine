import * as path from 'node:path';
import * as url from 'node:url';

import { mergeOpenApiSpecs } from '@ttoss/openapi-codegen';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

const SPECS_DIR = path.resolve(__dirname, '../../server/src/rest/openapi/v1');

/**
 * The prefix every REST operation shares. `oauth.yaml` also describes the
 * OAuth 2.1 protocol endpoints, which are mounted at the root with paths the
 * RFCs fix; they belong in the published description so a client can find the
 * flow, but not in a generated client. `/authorize` is a browser redirect with
 * no body to return, and `/token` takes a form-encoded body this codegen would
 * emit as JSON — a generated function for either would be broken rather than
 * merely unused. The server applies the same rule to its MCP tool surface
 * (`REST_PATH_PREFIX` in `src/lib/naturaliEngineTools.ts`).
 */
export const REST_PATH_PREFIX = '/api/v1/';

type SchemaObject = { [key: string]: unknown };

const SCHEMA_REF = '#/components/schemas/';
/** The keys a flattened member may carry; its `description` describes the member, not the node. */
const MEMBER_KEYS = new Set([
  '$ref',
  'type',
  'description',
  'properties',
  'required',
]);

const isObject = (value: unknown): value is SchemaObject => {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
};

const resolve = (args: {
  member: SchemaObject;
  schemas: SchemaObject;
}): SchemaObject => {
  const { member, schemas } = args;
  if (typeof member.$ref !== 'string') {
    return member;
  }
  const target = member.$ref.startsWith(SCHEMA_REF)
    ? schemas[member.$ref.slice(SCHEMA_REF.length)]
    : undefined;
  if (!isObject(target)) {
    throw new Error(`Unresolvable allOf member ${member.$ref}`);
  }
  return target;
};

const propertyNames = (schema: SchemaObject) => {
  return isObject(schema.properties) ? Object.keys(schema.properties) : [];
};

const redeclares = (members: SchemaObject[]) => {
  const names = members.flatMap(propertyNames);
  return new Set(names).size < names.length;
};

const assertPlainObject = (member: SchemaObject) => {
  const unknown = Object.keys(member).some((key) => {
    return !MEMBER_KEYS.has(key);
  });
  if (unknown || (member.type !== undefined && member.type !== 'object')) {
    throw new Error(
      `Cannot flatten an allOf member that is not a plain object schema: ${JSON.stringify(member)}`
    );
  }
};

/** Each property's schema, a later member's overriding an earlier's key by key. */
const mergeProperties = (members: SchemaObject[]) => {
  const properties: SchemaObject = {};
  for (const member of members) {
    const own = isObject(member.properties) ? member.properties : {};
    for (const [name, schema] of Object.entries(own)) {
      const earlier = properties[name];
      properties[name] =
        isObject(earlier) && isObject(schema)
          ? { ...earlier, ...schema }
          : schema;
    }
  }
  return properties;
};

/** The `allOf` node as one object schema of its members. */
const flatten = (args: {
  node: SchemaObject;
  members: SchemaObject[];
}): SchemaObject => {
  for (const member of args.members) {
    assertPlainObject(member);
  }
  const required = new Set(
    args.members.flatMap((member) => {
      return Array.isArray(member.required) ? member.required : [];
    })
  );
  const { allOf: _allOf, ...node } = args.node;
  return {
    ...node,
    type: 'object',
    properties: mergeProperties(args.members),
    ...(required.size > 0 ? { required: [...required] } : {}),
  };
};

/**
 * Rewrites every `allOf` whose members declare one property twice (a list's
 * `Page` and its typed `data`) as one object schema. The generator emits
 * `allOf` as an intersection, and an intersection of two array types gives
 * `.map` and `.find` the first member's `unknown` items.
 */
const flattenRedeclaredProperties = <T>(args: {
  value: T;
  schemas: SchemaObject;
}): T => {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map(walk);
    }
    if (!isObject(value)) {
      return value;
    }
    const node = Object.fromEntries(
      Object.entries(value).map(([key, child]) => {
        return [key, walk(child)];
      })
    );
    if (!Array.isArray(node.allOf) || !node.allOf.every(isObject)) {
      return node;
    }
    const members = node.allOf.map((member) => {
      return resolve({ member, schemas: args.schemas });
    });
    return redeclares(members) ? flatten({ node, members }) : node;
  };
  return walk(args.value) as T;
};

/** The v1 spec the SDK generates from: every spec file, REST paths only. */
export const mergedRestSpec = () => {
  const merged = mergeOpenApiSpecs({
    specsDir: SPECS_DIR,
    info: {
      title: 'naturali engine API',
      version: '1.0.0',
      description: 'naturali engine unified API',
    },
  });

  const restPaths = Object.fromEntries(
    Object.entries(merged.paths ?? {}).filter(([specPath]) => {
      return specPath.startsWith(REST_PATH_PREFIX);
    })
  );

  return {
    spec: flattenRedeclaredProperties({
      value: { ...merged, paths: restPaths },
      schemas: merged.components?.schemas ?? {},
    }),
    skipped:
      Object.keys(merged.paths ?? {}).length - Object.keys(restPaths).length,
  };
};
