import createDebug from 'debug';

import { reservedToolContextKeyErrors } from './formationsToolContext';
import type { ValidationError } from './formationsTypes';
import { validateFormationTemplate } from './formationsValidation';

const log = createDebug('naturali-engine:formationsStoredTemplate');

/**
 * What a formation's stored template breaks of the rules this release
 * enforces. A release can tighten a declarable schema under a deployed
 * formation; a read and a plan report it so no apply is the first to say so.
 * The synchronous pass only, so a read makes no handler call.
 */
export const storedTemplateErrors = (args: {
  template: unknown;
  projectPublicId: string;
}): ValidationError[] => {
  if (args.template === null || args.template === undefined) return [];
  const errors = [
    ...reservedToolContextKeyErrors(args.template),
    ...validateFormationTemplate(args.template, {
      projectPublicId: args.projectPublicId,
    }).errors,
  ];
  if (errors.length > 0) {
    log(
      'storedTemplateErrors: projectId=%s errors=%d',
      args.projectPublicId,
      errors.length
    );
  }
  return errors;
};
