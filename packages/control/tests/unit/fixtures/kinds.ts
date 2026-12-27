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

export const change = (args: {
  kind: string;
  set?: Record<string, JsonValue>;
  remove?: string[];
}): JsonObject => {
  const kind = kindJson(args.kind);
  for (const [pointer, value] of Object.entries(args.set ?? {})) {
    const { holder, last } = locate(kind, pointer);
    holder[last] = value;
  }
  for (const pointer of args.remove ?? []) {
    const { holder, last } = locate(kind, pointer);
    delete holder[last];
  }
  return kind;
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
