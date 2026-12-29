import fs from 'node:fs';
import path from 'node:path';

import {
  type JsonObject,
  type JsonValue,
  type Kind,
  validateKind,
} from 'src/index';

export const readJson = (file: string) => {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, '../../../conformance', file), 'utf-8')
  );
};

export const kindJson = (name: string): JsonObject => {
  return readJson(`kinds/${name}.json`);
};

/** The object or list that holds what a pointer names, and its last step. */
const locate = (root: JsonObject, pointer: string) => {
  const steps = pointer.split('/').slice(1);
  const last = (steps.pop() ?? '').replace('~1', '/').replace('~0', '~');
  let holder = root;
  for (const step of steps) {
    const next = (holder[step] ??= {});
    holder = next as JsonObject;
  }
  return { holder, last };
};

export type Edit = { set?: Record<string, JsonValue>; remove?: string[] };

/** The document itself, changed at these JSON Pointers. */
export const edit = <T extends JsonObject | JsonValue[]>(
  document: T,
  { set = {}, remove = [] }: Edit
): T => {
  for (const [pointer, value] of Object.entries(set)) {
    const { holder, last } = locate(document as JsonObject, pointer);
    holder[last] = value;
  }
  for (const pointer of remove) {
    const { holder, last } = locate(document as JsonObject, pointer);
    delete holder[last];
  }
  return document;
};

export const change = (args: Edit & { kind: string }): JsonObject => {
  return edit(kindJson(args.kind), args);
};

export const accepted = (json: JsonValue): Kind => {
  const { kind, problems } = validateKind(json);
  expect(problems).toEqual([]);
  if (!kind) throw new Error('the kind was refused');
  return kind;
};

export const bind = (id: string, type = 'user') => {
  return [{ type, id }];
};

export const RESTOCK_CONFIG = {
  subject: 'store:1',
  min: 5,
  restock_level: 10,
  target: 20,
  lead_time: 3600,
  max_silence: 600,
  roles: {
    meter: bind('m', 'service'),
    buyer: bind('b', 'agent'),
    reviewer: bind('r'),
    provisioner: bind('p'),
  },
};

/** A shelf that is only watched: nobody does anything about it. */
export const watchedShelf = () => {
  const { buyer: _, ...roles } = RESTOCK_CONFIG.roles;
  const row = { id: 'seen', when: true, status: 'OK', reason: 'level_ok' };
  const look = { needs: [], rows: [row] };
  const json = change({
    kind: 'restock',
    set: {
      '/key': 'watched',
      '/roles/reviewer/events': ['ask'],
      '/events': {
        ask: {
          input: {
            type: 'object',
            additionalProperties: false,
            required: [],
            properties: {},
          },
        },
      },
      '/config/properties/roles/required': Object.keys(roles),
      '/machine': {
        initial: 'normal',
        states: { normal: { meaning: 'rests', on: { tick: look } } },
        default: { ask: look },
      },
    },
    remove: ['/roles/buyer'],
  });
  return { kind: accepted(json), config: { ...RESTOCK_CONFIG, roles } };
};

export const FOUR_EYES_CONFIG = {
  subject: 'repo:1',
  n: 2,
  ttl: 60,
  confirm_within: 60,
  roles: {
    proposer: bind('ana'),
    approver: [...bind('ana'), ...bind('bia'), ...bind('caio')],
    executor: bind('x', 'agent'),
    meter: bind('m', 'service'),
    provisioner: bind('p'),
  },
};
