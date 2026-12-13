import { DomainError } from '../../errors';
import type { ValidationError } from '../formationsTypes';
import { holdsFormationExpression } from './formationSpecLoader';

/**
 * Runs, at validation, a check the module's create or update runs, so a value
 * the write refuses is refused at validate and plan with the write's message
 * (`tests/harness/formationWriteChecks.test.mjs`). The error is on the field
 * the refusal names in `meta.field` when it is within `fields`, else on the
 * first of them; the check is skipped while any of them holds a
 * `ref`/`param`/`sub`, which the write checks once resolved.
 */
export const pushWriteCheckErrors = (args: {
  properties: Record<string, unknown>;
  basePath: string;
  errors: ValidationError[];
  fields: readonly [string, ...string[]];
  /** Throws a `DomainError` or returns the message of a refusal. */
  check: () => string | null | undefined | void;
}): void => {
  const { properties, fields } = args;
  if (
    fields.some((field) => {
      return holdsFormationExpression(properties[field]);
    })
  ) {
    return;
  }
  const pathOf = (field: unknown): string => {
    const within =
      typeof field === 'string' &&
      fields.some((declared) => {
        return field === declared || field.startsWith(`${declared}.`);
      });
    return `${args.basePath}.${within ? field : fields[0]}`;
  };
  try {
    const message = args.check();
    if (message) args.errors.push({ path: pathOf(undefined), message });
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    args.errors.push({
      path: pathOf(error.meta?.field),
      message: error.message,
    });
  }
};
