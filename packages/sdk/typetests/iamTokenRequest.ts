/**
 * Compiled by `pnpm typecheck`: each `@ts-expect-error` line is an inline
 * token policy the token write refuses, so an SDK that accepts it fails the check.
 */
import type { IamTokenRequest } from '../src/index';

export const accepted: IamTokenRequest = {
  policy: {
    statement: [
      {
        effect: 'Allow',
        action: ['agents:CreateAgentGeneration'],
        condition: { StringEquals: { 'iam:ResourceTag/env': 'prod' } },
      },
    ],
  },
};

export const refused: IamTokenRequest[] = [
  {
    policy: {
      statement: [
        {
          effect: 'Allow',
          action: ['files:GetFile'],
          // @ts-expect-error a condition value is a string, never a number
          condition: { StringEquals: { 'iam:ResourceTag/tier': 1 } },
        },
      ],
    },
  },
  {
    policy: {
      statement: [
        {
          // @ts-expect-error an effect is Allow or Deny
          effect: 'Maybe',
          action: ['files:GetFile'],
        },
      ],
    },
  },
];
