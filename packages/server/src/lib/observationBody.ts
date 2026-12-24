import {
  canonicalJson,
  CanonicalJsonError,
  type JsonObject,
  type JsonValue,
  MAX_LIST_ITEMS,
} from '@naturali/control';

import { DomainError } from '../errors';
import { parseIsoTime } from './jsonLogicTime';

/** What a caller sends, its shape checked against the spec by the route. */
export type ObservationInput = {
  subject: string;
  name: string;
  revision?: string | null;
  value?: JsonValue;
  observed_at: string;
  valid_until?: string | null;
  causation?: string | null;
  withdraws?: string | null;
};

/** An observation as it is recorded, whichever way its times were written. */
export type ObservationContent = JsonObject & {
  subject: string;
  name: string;
  revision: string | null;
  value: JsonValue;
  observed_at: string;
  valid_until: string | null;
  causation: string | null;
  withdraws: string | null;
};

const MAX_VALUE_BYTES = 16 * 1024;

/** A withdrawal says which reading does not count, and measures nothing. */
const ONLY_IN_A_READING = [
  'value',
  'revision',
  'valid_until',
  'causation',
] as const;

const invalid = (field: string, message: string): DomainError => {
  return new DomainError('VALIDATION_FAILED', message, { field });
};

const readTime = (field: string, value: string): string => {
  const time = parseIsoTime(value);
  const written = Number.isNaN(time) ? '' : new Date(time).toISOString();
  // The database keeps no year 0, and a five-digit year does not sort as text.
  if (!/^\d{4}-/.test(written) || written.startsWith('0000')) {
    throw invalid(
      field,
      `${field} must be an ISO 8601 date-time with a UTC offset.`
    );
  }
  return written;
};

const hasLongList = (value: JsonValue): boolean => {
  if (typeof value !== 'object' || value === null) return false;
  if (Array.isArray(value) && value.length > MAX_LIST_ITEMS) return true;
  return Object.values(value).some(hasLongList);
};

const assertRecordable = (content: ObservationContent): void => {
  const { value } = content;
  const bytes = (part: JsonValue, field: string): number => {
    try {
      return Buffer.byteLength(canonicalJson(part));
    } catch (error) {
      if (!(error instanceof CanonicalJsonError)) throw error;
      throw invalid(field, `The observation is refused: ${error.message}.`);
    }
  };
  if (bytes(value, 'value') > MAX_VALUE_BYTES) {
    throw invalid('value', `value takes at most ${MAX_VALUE_BYTES} bytes.`);
  }
  if (hasLongList(value)) {
    throw invalid(
      'value',
      `A list in value has at most ${MAX_LIST_ITEMS} items.`
    );
  }
  // One level down, as a digest holds it: nesting has a limit there too.
  bytes([content], 'body');
};

export const readObservation = (
  input: ObservationInput
): ObservationContent => {
  const withdraws = input.withdraws ?? null;
  if (withdraws === null && input.value === undefined) {
    throw invalid(
      'value',
      'value is required; null records that there is nothing.'
    );
  }
  const extra = ONLY_IN_A_READING.find((field) => {
    return withdraws !== null && (input[field] ?? null) !== null;
  });
  if (extra) {
    throw invalid(extra, `A withdrawal takes no ${extra}.`);
  }
  const content = {
    subject: input.subject,
    name: input.name,
    revision: input.revision ?? null,
    value: input.value ?? null,
    observed_at: readTime('observed_at', input.observed_at),
    valid_until:
      typeof input.valid_until === 'string'
        ? readTime('valid_until', input.valid_until)
        : null,
    causation: input.causation ?? null,
    withdraws,
  };
  assertRecordable(content);
  return content;
};
