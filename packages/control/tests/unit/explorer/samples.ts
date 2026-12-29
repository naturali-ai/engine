import type { JsonObject, JsonValue, Kind } from 'src/index';

import {
  bind,
  change,
  FOUR_EYES_CONFIG,
  kindJson,
  LEVEL_CONFIG,
} from '../fixtures/kinds';
import { changeWorld } from './change';
import { hastyWorld, stockWorld } from './stock';

export type Edit = { set?: Record<string, JsonValue>; remove?: string[] };

/** A planted defect may be one that `validateKind` refuses. */
export const edited = (kind: string, edit: Edit): Kind => {
  return JSON.parse(JSON.stringify(change({ kind, ...edit })));
};

/** The kind without the row, or with it changed. */
export const withRow = (args: {
  kind: string;
  /** The rows, by their pointer. */
  at: string;
  id: string;
  change?: JsonObject;
}): Edit => {
  const { kind, at, id, change: changes } = args;
  const steps = `/machine/states/${at}`.split('/').slice(1);
  let rows: JsonValue = kindJson(kind);
  for (const step of steps) rows = (rows as JsonObject)[step];
  const edit = (rows as JsonObject[]).flatMap((row) => {
    if (row.id !== id) return [row];
    return changes ? [{ ...row, ...changes }] : [];
  });
  if (JSON.stringify(edit) === JSON.stringify(rows)) {
    throw new Error(`no row "${id}" changes`);
  }
  return { set: { [`/machine/states/${at}`]: edit } };
};

export const SHELF = { act_at: 0, back_at: 2, aim_at: 3 };

export const shelf = (args: {
  correct_within: number;
  silent_for: number;
  fresh_for: number;
  edit?: Edit;
}) => {
  const { edit = {}, ...times } = args;
  return {
    kind: edited('level', edit),
    config: { ...LEVEL_CONFIG, ...SHELF, hold_for: 1, ...times },
    slack: 1,
  };
};

const SHORT = { correct_within: 2, silent_for: 2, fresh_for: 3 };

export const stocked = (edit?: Edit) => {
  return { ...shelf({ ...SHORT, edit }), world: stockWorld(SHELF) };
};

/** The same shelf, where people err and stock comes back. */
export const hastyShelf = (args: { edit?: Edit; returns?: number } = {}) => {
  const { edit, returns = 1 } = args;
  const world = hastyWorld({ ...SHELF, returns });
  return { ...shelf({ ...SHORT, edit }), world };
};

const PEOPLE = {
  approver: [...bind('ana'), ...bind('bia'), ...bind('caio')],
};

export const fourEyes = (edit: Edit = {}, times: JsonObject = {}) => {
  const roles = { ...FOUR_EYES_CONFIG.roles, ...PEOPLE };
  return {
    kind: edited('four-eyes', edit),
    config: { ...FOUR_EYES_CONFIG, ttl: 2, confirm_within: 2, roles, ...times },
    world: changeWorld,
    slack: 1,
  };
};
