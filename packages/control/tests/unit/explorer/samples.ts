import type { JsonObject, JsonValue, Kind } from 'src/index';

import {
  bind,
  change,
  FOUR_EYES_CONFIG,
  RESTOCK_CONFIG,
} from '../fixtures/kinds';
import { changeWorld } from './change';
import { stockWorld } from './stock';

export type Edit = { set?: Record<string, JsonValue>; remove?: string[] };

/** A planted defect may be one that `validateKind` refuses. */
export const edited = (kind: string, edit: Edit): Kind => {
  return JSON.parse(JSON.stringify(change({ kind, ...edit })));
};

const AGE = '/inputs/0/max_age';

export const SHELF = { min: 1, restock_level: 2, target: 3 };

export const shelf = (args: {
  lead_time: number;
  max_silence: number;
  max_age: number;
  edit?: Edit;
}) => {
  const { lead_time, max_silence, max_age, edit } = args;
  const set = { [AGE]: max_age, ...edit?.set };
  return {
    kind: edited('restock', { ...edit, set }),
    config: { ...RESTOCK_CONFIG, ...SHELF, lead_time, max_silence },
    slack: 1,
  };
};

const SHORT = { lead_time: 2, max_silence: 2, max_age: 3 };

export const restock = (edit?: Edit) => {
  return { ...shelf({ ...SHORT, edit }), world: stockWorld(SHELF) };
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
