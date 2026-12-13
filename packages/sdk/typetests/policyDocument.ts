/**
 * Compiled by `pnpm typecheck`: each `@ts-expect-error` line is a condition
 * the policy write refuses, so an SDK that accepts it fails the check.
 */
import type { PolicyDocument } from '../src/index';

export const accepted: PolicyDocument = {
  statement: [
    {
      effect: 'Allow',
      action: ['files:GetFile'],
      condition: {
        StringEquals: { 'iam:ResourceTag/env': 'prod' },
        StringNotEquals: { 'iam:ResourceTag/team': 'ops' },
        StringLike: { 'iam:ResourceTag/owner': '${iam:ActorId}' },
      },
    },
  ],
};

export const refused: PolicyDocument[] = [
  {
    statement: [
      {
        effect: 'Allow',
        action: ['files:GetFile'],
        // @ts-expect-error a condition value is a string, never an array
        condition: { StringLike: { 'iam:ResourceTag/env': ['prod'] } },
      },
    ],
  },
  {
    statement: [
      {
        effect: 'Allow',
        action: ['files:GetFile'],
        // @ts-expect-error a condition value is a string, never a number
        condition: { StringEquals: { 'iam:ResourceTag/tier': 1 } },
      },
    ],
  },
  {
    statement: [
      {
        effect: 'Allow',
        action: ['files:GetFile'],
        // @ts-expect-error an operator outside the three the policy write accepts
        condition: { NumericEquals: { 'iam:ResourceTag/tier': '1' } },
      },
    ],
  },
];
