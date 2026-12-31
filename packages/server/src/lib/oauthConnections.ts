import crypto from 'node:crypto';

import { generatePkce, generateState } from '@ttoss/oauth-client';
import { Op } from '@ttoss/postgresdb';
import createDebug from 'debug';
import { db } from 'src/db';
import { paginatedList } from 'src/lib/pagination';
import { makeResourceAccessor } from 'src/lib/resourceAccessor';

import { DomainError } from '../errors';
import { findActor } from './actorResolution';
import { loggableError } from './loggableError';
import type { ResourceIncludes } from './modelIncludes';
import {
  type OauthClientRow,
  oauthClients,
  resolveOauthClient,
} from './oauthClients';
import { assertStartShape, invalidField } from './oauthConnectionStartShape';
import {
  authorizeUrl,
  oauthEndpointClient,
  type TokenSet,
} from './oauthTokenEndpoint';
import { projectScopeWhere } from './projectScope';
import { decryptValue, encryptValue } from './secrets';
import { SERVED_ROUTE_PREFIX } from './servedRoutePrefix';
import { rowSrn } from './srnNames';

const log = createDebug('naturali-engine:oauth-connections');

const STATE_TTL_MS = 10 * 60 * 1000;

export type OauthConnectionRow = InstanceType<
  (typeof db)['OauthConnection']
> & {
  project?: InstanceType<(typeof db)['Project']>;
  oauthClient?: OauthClientRow;
  actor?: InstanceType<(typeof db)['Actor']>;
};

export const connectionIncludes = (): ResourceIncludes => {
  return [
    { model: db.Project, as: 'project' },
    {
      model: db.OauthProviderClient,
      as: 'oauthClient',
      include: [{ model: db.Project, as: 'project' }],
    },
    { model: db.Actor, as: 'actor' },
  ];
};

export const oauthConnections = makeResourceAccessor<OauthConnectionRow>({
  model: () => {
    return db.OauthConnection;
  },
  includes: connectionIncludes,
  label: 'OAuth connection',
});

export const mapOauthConnection = (row: OauthConnectionRow) => {
  return {
    id: row.publicId,
    srn: rowSrn({ type: 'oauth_connection', row }),
    project_id: row.project?.publicId,
    oauth_client_id: row.oauthClient?.publicId,
    actor_id: row.actor?.publicId,
    status: row.status,
    scopes: row.grantedScopes ?? [],
    expires_at: row.accessTokenExpiresAt,
    connected_at: row.connectedAt,
    error: row.error,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
};

export const hashState = (state: string): string => {
  return crypto.createHash('sha256').update(state).digest('hex');
};

/** The ciphertext columns for a token set; a missing refresh token is kept. */
export const tokenColumns = (tokens: TokenSet) => {
  return {
    encryptedAccessToken: encryptValue(tokens.accessToken),
    ...(tokens.refreshToken
      ? { encryptedRefreshToken: encryptValue(tokens.refreshToken) }
      : {}),
    accessTokenExpiresAt: tokens.expiresAt,
  };
};

const defaultRedirectUri = (): string | null => {
  const base = process.env.NATURALI_ENGINE_BASE_URL;
  return base
    ? `${base.replace(/\/+$/, '')}${SERVED_ROUTE_PREFIX}/oauth-connections/callback`
    : null;
};

/** The project a client lives in, for the route to authorize against. */
export const findOauthClientScope = async (args: { id: string }) => {
  const scope = await oauthClients.findScope({ id: args.id });
  if (!scope) {
    throw new DomainError(
      'OAUTH_CLIENT_NOT_FOUND',
      `OAuth client '${args.id}' not found.`
    );
  }
  return scope;
};

const loadStartClient = async (args: {
  oauthClientId: string;
  signIn: boolean;
  link: boolean;
}) => {
  const client = await oauthClients.getByPublicId({
    id: args.oauthClientId,
    errorCode: 'OAUTH_CLIENT_NOT_FOUND',
  });
  if (args.signIn && !client.identity) {
    throw invalidField(
      'sign_in',
      `OAuth client '${args.oauthClientId}' declares no identity, so it cannot sign a person in; set its identity first.`
    );
  }
  if (args.link && !client.identity) {
    throw invalidField(
      'link',
      `OAuth client '${args.oauthClientId}' declares no identity, so it cannot prove one to link; set its identity first.`
    );
  }
  const redirectUri = client.redirectUri ?? defaultRedirectUri();
  if (!redirectUri) {
    throw new DomainError(
      'VALIDATION_FAILED',
      'The OAuth client has no redirect_uri and NATURALI_ENGINE_BASE_URL is not set, so there is no callback URL to send the provider.'
    );
  }
  return { client, redirectUri };
};

const loadActorRowId = async (args: {
  actorId: string;
  projectId: number;
}): Promise<number> => {
  const actor = await findActor({
    where: { publicId: args.actorId, projectId: args.projectId },
  });
  if (!actor) {
    throw new DomainError(
      'ACTOR_NOT_FOUND',
      `Actor '${args.actorId}' not found.`
    );
  }
  return actor.id as number;
};

/** A fresh single-use `state` and PKCE verifier, and the columns that hold them. */
const newPendingAuthorization = (args: {
  pkce: boolean;
  redirectUri: string;
  returnUrl?: string;
  link: boolean;
  createActor: boolean;
  now: Date;
}) => {
  const state = generateState();
  const pkce = args.pkce ? generatePkce() : null;
  const codeVerifier = pkce?.codeVerifier ?? null;
  return {
    state,
    codeChallenge: pkce?.codeChallenge ?? null,
    columns: {
      stateHash: hashState(state),
      stateExpiresAt: new Date(args.now.getTime() + STATE_TTL_MS),
      encryptedCodeVerifier: codeVerifier ? encryptValue(codeVerifier) : null,
      redirectUri: args.redirectUri,
      returnUrl: args.returnUrl ?? null,
      linksIdentity: args.link,
      signInCreatesActor: args.createActor,
    },
  };
};

/**
 * The connection the start writes: the actor's own, restarted, or a new one;
 * a sign-in's is always new and holds no actor. Sign-ins abandoned before
 * their callback are removed.
 */
const writeStartedRow = async (args: {
  client: OauthClientRow;
  actorRowId: number | null;
  columns: ReturnType<typeof newPendingAuthorization>['columns'];
  now: Date;
}) => {
  const { client, actorRowId } = args;
  if (actorRowId === null) {
    await db.OauthConnection.destroy({
      where: {
        oauthClientId: client.id,
        actorId: null,
        stateExpiresAt: { [Op.lt]: args.now },
      },
    });
  }
  const existing =
    actorRowId === null
      ? null
      : await db.OauthConnection.findOne({
          where: { oauthClientId: client.id, actorId: actorRowId },
        });
  if (existing) await existing.update(args.columns);
  const row =
    existing ??
    (await db.OauthConnection.create({
      projectId: client.projectId,
      oauthClientId: client.id,
      actorId: actorRowId,
      status: 'pending',
      ...args.columns,
    }));
  return { row, created: !existing };
};

export const startOauthConnection = async (args: {
  oauthClientId: string;
  actorId?: string;
  signIn: boolean;
  link: boolean;
  createActor?: boolean;
  returnUrl?: string;
  now?: Date;
}) => {
  log(
    'startOauthConnection: client=%s actor=%s signIn=%s link=%s',
    args.oauthClientId,
    args.actorId,
    args.signIn,
    args.link
  );
  assertStartShape(args);
  const { client, redirectUri } = await loadStartClient(args);
  const actorRowId =
    args.actorId === undefined
      ? null
      : await loadActorRowId({
          actorId: args.actorId,
          projectId: client.projectId,
        });
  const now = args.now ?? new Date();
  const pending = newPendingAuthorization({
    pkce: client.pkce,
    redirectUri,
    returnUrl: args.returnUrl,
    link: args.link,
    createActor: args.createActor ?? true,
    now,
  });
  const { row, created } = await writeStartedRow({
    client,
    actorRowId,
    columns: pending.columns,
    now,
  });
  log('startOauthConnection: connection=%s created=%s', row.publicId, created);

  return {
    created,
    connection: {
      ...mapOauthConnection(await oauthConnections.reload(row)),
      authorize_url: authorizeUrl({
        client,
        redirectUri,
        state: pending.state,
        codeChallenge: pending.codeChallenge,
      }),
      authorize_url_expires_at: pending.columns.stateExpiresAt,
    },
  };
};

/** `undefined`: no filter; `null`: a filter that matches nothing here. */
const resolveFilterId = async (args: {
  find: (where: Record<string, unknown>) => Promise<{ id?: unknown } | null>;
  publicId?: string;
  projectIds?: number[];
}): Promise<number | null | undefined> => {
  if (!args.publicId) return undefined;
  const row = await args.find({
    publicId: args.publicId,
    ...projectScopeWhere({ projectIds: args.projectIds }),
  });
  return row ? Number(row.id) : null;
};

/** `projectIds` undefined is no project filter (an admin's unscoped read). */
export const listOauthConnections = async (args: {
  projectIds?: number[];
  actorId?: string;
  oauthClientId?: string;
  limit?: number;
  cursor?: string;
}) => {
  const actorId = await resolveFilterId({
    find: (where) => {
      return findActor({ where, attributes: ['id'] });
    },
    publicId: args.actorId,
    projectIds: args.projectIds,
  });
  const oauthClientId = await resolveFilterId({
    find: (where) => {
      return db.OauthProviderClient.findOne({ where, attributes: ['id'] });
    },
    publicId: args.oauthClientId,
    projectIds: args.projectIds,
  });
  // A filter id that names nothing here matches no row.
  const projectIds =
    actorId === null || oauthClientId === null ? [] : args.projectIds;
  return paginatedList({
    limit: args.limit,
    cursor: args.cursor,
    filters: {
      projectIds: args.projectIds,
      actorId: args.actorId,
      oauthClientId: args.oauthClientId,
    },
    where: {
      ...projectScopeWhere({ projectIds }),
      ...(actorId ? { actorId } : {}),
      ...(oauthClientId ? { oauthClientId } : {}),
    },
    order: [['createdAt', 'ASC']],
    model: db.OauthConnection,
    query: ({ where, limit, order }) => {
      return db.OauthConnection.findAll({
        where,
        include: connectionIncludes(),
        order,
        limit,
      }) as Promise<OauthConnectionRow[]>;
    },
    map: mapOauthConnection,
  });
};

export const getOauthConnection = async (args: { id: string }) => {
  return mapOauthConnection(
    await oauthConnections.getByPublicId({ id: args.id })
  );
};

export const deleteOauthConnection = async (args: { id: string }) => {
  const row = await oauthConnections.getByPublicId({ id: args.id });
  const stored = row.encryptedRefreshToken ?? row.encryptedAccessToken;
  const client =
    stored && row.oauthClient
      ? await resolveOauthClient(row.oauthClient)
      : null;
  // Best effort: the grant is deleted whether or not the provider answers.
  if (stored && client?.revocationUrl) {
    try {
      await oauthEndpointClient(client).revokeToken({
        token: decryptValue(stored),
        tokenTypeHint: row.encryptedRefreshToken
          ? 'refresh_token'
          : 'access_token',
      });
    } catch (error) {
      log('deleteOauthConnection: revoke failed %o', loggableError(error));
    }
  }
  log('deleteOauthConnection: connection=%s', row.publicId);
  await row.destroy();
};
