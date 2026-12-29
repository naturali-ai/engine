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
const METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete'];

export const SERVED_ACTOR_EXTENSION = 'x-naturali-engine-served-actor';

/** Every spec file, parsed, by its name. */
export const specs = Object.fromEntries(
  fs
    .readdirSync(specDir)
    .filter((file) => {
      return file.endsWith('.yaml');
    })
    .map((file) => {
      return [file, load(fs.readFileSync(path.join(specDir, file), 'utf-8'))];
    })
);

/** `METHOD /path/:param` under `/api/v1`, as a router registers it. */
const routeOf = (method, template) => {
  const local = template
    .replace(/^\/api\/v1/, '')
    .replace(/\{(\w+)\}/g, ':$1');
  return `${method.toUpperCase()} ${local}`;
};

/** Every operation of the API, with the spec file and route it is served on. */
export const specOperations = () => {
  return Object.entries(specs).flatMap(([file, spec]) => {
    return Object.entries(spec?.paths ?? {}).flatMap(([template, item]) => {
      return METHODS.flatMap((method) => {
        const operation = item[method];
        return operation
          ? [
              {
                file,
                route: routeOf(method, template),
                operation,
                parameters: [
                  ...(item.parameters ?? []),
                  ...(operation.parameters ?? []),
                ],
              },
            ]
          : [];
      });
    });
  });
};
