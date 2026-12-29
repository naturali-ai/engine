import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverRoot = fileURLToPath(
  new URL('../../packages/server', import.meta.url)
);
const { load } = createRequire(path.join(serverRoot, 'package.json'))(
  'js-yaml'
);
const specDir = path.join(serverRoot, 'src/rest/openapi/v1');
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

const specs = Object.fromEntries(
  fs
    .readdirSync(specDir)
    .filter((file) => {
      return file.endsWith('.yaml');
    })
    .map((file) => {
      return [file, load(fs.readFileSync(path.join(specDir, file), 'utf-8'))];
    })
);

/** `[file, node]` with every `$ref` followed, across spec files. */
const resolve = (file, node) => {
  if (!node?.$ref) return [file, node];
  const [target, pointer] = node.$ref.split('#');
  const next = target ? path.basename(target) : file;
  let found = specs[next];
  for (const key of pointer.split('/').filter(Boolean)) found = found?.[key];
  return resolve(next, found);
};

/** The top-level properties a schema declares, through its compositions. */
const properties = (file, schema) => {
  const [at, node] = resolve(file, schema);
  if (!node) return new Map();
  const found = new Map(
    Object.entries(node.properties ?? {}).map(([name, value]) => {
      return [name, [at, value]];
    })
  );
  for (const key of ['allOf', 'oneOf', 'anyOf']) {
    for (const part of node[key] ?? []) {
      for (const [name, value] of properties(at, part)) found.set(name, value);
    }
  }
  return found;
};

/** Whether an answer, or each item of a page it holds, names an actor. */
const namesActor = (file, schema) => {
  const own = properties(file, schema);
  if (own.has('actor_id')) return true;
  const data = own.get('data');
  if (!data) return false;
  const [at, array] = resolve(...data);
  return array?.items ? properties(at, array.items).has('actor_id') : false;
};

/** `METHOD /path/:param` under `/api/v1`, as a route handler spells it. */
const operationName = (method, route) => {
  const local = route.replace(/^\/api\/v1/, '').replace(/\{(\w+)\}/g, ':$1');
  return `${method.toUpperCase()} ${local}`;
};

/** Whether an operation's JSON body takes an `actor_id`. */
const takesActor = (file, operation) => {
  const [at, body] = resolve(file, operation?.requestBody);
  const schema = body?.content?.['application/json']?.schema;
  return schema !== undefined && properties(at, schema).has('actor_id');
};

/** Every operation whose JSON body takes an `actor_id`. */
export const actorTakingOperations = () => {
  const found = [];
  for (const [file, spec] of Object.entries(specs)) {
    for (const [route, item] of Object.entries(spec.paths ?? {})) {
      for (const method of METHODS) {
        if (takesActor(file, item[method])) {
          found.push(operationName(method, route));
        }
      }
    }
  }
  return found.sort();
};

/**
 * Every operation whose success answer names an actor (`actor_id` on the item,
 * or on each item of the page), as `METHOD /path/:param` under `/api/v1`.
 */
export const actorNamingOperations = () => {
  const found = new Set();
  for (const [file, spec] of Object.entries(specs)) {
    for (const [route, item] of Object.entries(spec.paths ?? {})) {
      for (const method of METHODS) {
        const responses = item[method]?.responses ?? {};
        const named = ['200', '201'].some((status) => {
          const [at, response] = resolve(file, responses[status]);
          const schema = response?.content?.['application/json']?.schema;
          return schema !== undefined && namesActor(at, schema);
        });
        if (!named) continue;
        found.add(operationName(method, route));
      }
    }
  }
  return [...found].sort();
};
