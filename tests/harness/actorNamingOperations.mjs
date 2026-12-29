import path from 'node:path';

import { specOperations, specs } from './servedActorOperations.mjs';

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

/** Whether an operation's success answer names an actor. */
const answersActor = ({ file, operation }) => {
  return ['200', '201'].some((status) => {
    const [at, response] = resolve(file, operation.responses?.[status]);
    const schema = response?.content?.['application/json']?.schema;
    return schema !== undefined && namesActor(at, schema);
  });
};

/** Whether an operation's JSON body takes an `actor_id`. */
const bodyTakesActor = (file, operation) => {
  const [at, body] = resolve(file, operation.requestBody);
  const schema = body?.content?.['application/json']?.schema;
  return schema !== undefined && properties(at, schema).has('actor_id');
};

/** Whether an operation takes an `actor_id`, in its path, query or body. */
export const takesActor = ({ file, operation, parameters }) => {
  return (
    bodyTakesActor(file, operation) ||
    parameters.some((parameter) => {
      return resolve(file, parameter)[1]?.name === 'actor_id';
    })
  );
};

const STORED_CONTENT_FIELD = /(^|_)(document|file)_(id|ids|paths?)$/;

/** Whether a schema declares a matching property, at any depth. */
const declares = (file, node, field, seen = new Set()) => {
  if (typeof node !== 'object' || node === null || seen.has(node)) return false;
  seen.add(node);
  if (node.$ref) return declares(...resolve(file, node), field, seen);
  return (
    Object.keys(node.properties ?? {}).some((name) => {
      return field.test(name);
    }) ||
    Object.values(node).some((value) => {
      return declares(file, value, field, seen);
    })
  );
};

/**
 * Whether an operation's body names a stored document or file. One acting on
 * files and documents themselves is told by its resource type.
 */
export const namesStoredContent = ({ file, operation }) => {
  const type = operation['x-iam-resource-type'];
  return (
    !['document', 'file'].includes(type) &&
    declares(file, operation.requestBody, STORED_CONTENT_FIELD)
  );
};

/** Every operation whose JSON body takes an `actor_id`. */
export const actorTakingOperations = () => {
  return specOperations()
    .filter(({ file, operation }) => {
      return bodyTakesActor(file, operation);
    })
    .map(({ route }) => {
      return route;
    })
    .sort();
};

/**
 * Every operation whose success answer names an actor (`actor_id` on the item,
 * or on each item of the page), as `METHOD /path/:param` under `/api/v1`.
 */
export const actorNamingOperations = () => {
  return specOperations()
    .filter(answersActor)
    .map(({ route }) => {
      return route;
    })
    .sort();
};
