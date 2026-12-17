import {
  createStaticCode,
  deleteStaticCode,
  getStaticCode,
  parseStaticCode,
  parseStaticCodeExpiry,
  updateStaticCode,
} from '../actorAuthStaticCodes';
import { normalizeSignInEmail } from '../actorSignInCodeShape';
import { defineFormationModule } from './defineFormationModule';
import { pushWriteCheckErrors } from './formationWriteCheck';

const FIELD_CHECKS = {
  email: normalizeSignInEmail,
  code: parseStaticCode,
  expires_at: parseStaticCodeExpiry,
} as const;

// `code` cannot be read back, so `writeOnly` diffs it against the last-applied
// snapshot and every update re-sends it.
export const actorAuthStaticCodesFormationModule = defineFormationModule({
  resourceType: 'actor_auth_static_code',
  resourceLabel: 'static code',
  authorization: {
    srnResourceType: 'actor_auth_static_code',
    create: 'actor-auth:CreateStaticCode',
    update: 'actor-auth:UpdateStaticCode',
    delete: 'actor-auth:DeleteStaticCode',
  },

  extraChecks: (args) => {
    for (const [field, check] of Object.entries(FIELD_CHECKS)) {
      if (args.properties[field] === undefined) continue;
      pushWriteCheckErrors({
        ...args,
        fields: [field],
        check: () => {
          check(args.properties[field]);
        },
      });
    }
  },

  create: ({ properties, projectId }) => {
    return createStaticCode({
      projectId,
      email: properties.email,
      code: properties.code,
      expiresAt: properties.expires_at,
    });
  },

  update: ({ properties, physicalResourceId }) => {
    return updateStaticCode({
      id: physicalResourceId,
      fields: {
        email: properties.email,
        code: properties.code,
        // An omitted expiry is no expiry, as on create.
        expires_at: properties.expires_at ?? null,
      },
    });
  },

  remove: ({ physicalResourceId }) => {
    return deleteStaticCode({ id: physicalResourceId, missing: 'ignore' });
  },

  fetch: ({ physicalResourceId }) => {
    return getStaticCode({ id: physicalResourceId });
  },

  read: (staticCode) => {
    return {
      email: staticCode.email,
      ...(staticCode.expires_at
        ? { expires_at: staticCode.expires_at.toISOString() }
        : {}),
    };
  },

  writeOnly: true,

  writeOnlyProperties: ['code'],
});
