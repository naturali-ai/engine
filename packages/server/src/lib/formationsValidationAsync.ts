/**
 * The half of template validation that reads stored state or leaves the
 * process: an agent's grant against its tools (`formationAgentGrant.ts`), and
 * a registration declaring the `validate` capability, which gets a plan-time
 * round trip to its handler for the checks a JSON Schema cannot express.
 *
 * Beside `formationsValidation.ts` rather than inside it so that file stays
 * synchronous: `validateFormationTemplate` is called from tests, the plan
 * pipeline and four routes, and making it async for one optional capability
 * would ripple through all of them.
 */

import { agentGrantChecks } from './formationAgentGrant';
import { normalizeDeclaredProperties } from './formationsProperties';
import { getFormationModule } from './formationsRegistry';
import { assertNoReservedToolContextKeysInTemplate } from './formationsToolContext';
import type { ValidationError, ValidationResult } from './formationsTypes';
import { validateFormationTemplate } from './formationsValidation';
import { isPlainObject } from './plainObject';

/**
 * The handler errors for one resource declaration, or nothing when its type
 * declares no async validation.
 */
const validateDeclaration = async (args: {
  logicalId: string;
  declRaw: unknown;
}): Promise<ValidationError[]> => {
  const { logicalId, declRaw } = args;
  if (!isPlainObject(declRaw)) return [];

  const type = declRaw.type;
  if (typeof type !== 'string') return [];

  const hook = getFormationModule({
    resourceType: type,
  })?.validatePropertiesAsync;
  if (!hook) return [];

  return hook({
    // The same shallow declaration normalization the synchronous seam applies,
    // so a handler sees the key spelling the schema declares.
    properties: isPlainObject(declRaw.properties)
      ? normalizeDeclaredProperties(declRaw.properties)
      : declRaw.properties,
    basePath: `resources.${logicalId}.properties`,
  });
};

/**
 * The template's own validation, plus its agents' grants and whatever its
 * resource types want to ask an external handler.
 *
 * The handler pass runs **only** on a template that already validates locally.
 * A template with a malformed resource has nothing coherent to ask a handler
 * about, and asking anyway would send a half-checked bag to an external service
 * on every typo.
 *
 * `projectPublicId` is required so a route that has the formation's project
 * plans what its apply would refuse; `null` only where there is no project.
 */
export const validateFormationTemplateAsync = async (args: {
  template: unknown;
  projectPublicId: string | null;
}): Promise<ValidationResult> => {
  const { template } = args;
  assertNoReservedToolContextKeysInTemplate(template);
  const result = validateFormationTemplate(template, {
    projectPublicId: args.projectPublicId,
  });
  if (!result.valid) return result;

  /* istanbul ignore next — a valid template always parses to a resources map. */
  const resources =
    isPlainObject(template) && isPlainObject(template.resources)
      ? template.resources
      : {};

  const grant = await agentGrantChecks({
    resources,
    projectPublicId: args.projectPublicId,
  });
  const errors: ValidationError[] = [...grant.errors];
  const warnings = [...result.warnings, ...grant.warnings];
  for (const [logicalId, declRaw] of Object.entries(resources)) {
    errors.push(...(await validateDeclaration({ logicalId, declRaw })));
  }

  if (errors.length === 0) return { ...result, warnings };
  return { valid: false, errors, warnings };
};
