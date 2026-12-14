/**
 * Compiled by `pnpm typecheck`: each `@ts-expect-error` line is a value a
 * deploy does not substitute, so an SDK type that accepts it fails the check.
 */
import {
  type FormationExpression,
  type IntrinsicExpression,
  type IntrinsicKind,
  isFormationExpression,
} from '../src/index';

export const kinds: IntrinsicKind[] = [
  'ref',
  'srn',
  'param',
  'sub',
  'ref_attr',
];

export const accepted: FormationExpression[] = [
  { ref: 'Agent' },
  { srn: 'Agent' },
  { param: 'Env' },
  { sub: 'agent-${Env}' },
  { ref_attr: 'Agent.id' },
];

export const srn: IntrinsicExpression<'srn'> = { srn: 'Agent' };

export const refused: FormationExpression[] = [
  // @ts-expect-error an intrinsic's value is a string
  { ref: 1 },
  // @ts-expect-error a key outside the grammar is a literal
  { get_att: 'Agent' },
];

// @ts-expect-error a key outside the grammar is not an intrinsic kind
export const unknownKind: IntrinsicKind = 'get_att';

export const narrowed = (value: unknown): string | undefined => {
  return isFormationExpression(value) ? Object.values(value)[0] : undefined;
};
