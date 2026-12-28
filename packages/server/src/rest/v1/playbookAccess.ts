import type { Context } from 'src/Context';
import { DomainError } from 'src/errors';
import { writingGenerationOf } from 'src/lib/onBehalfOf';
import { readsShowing } from 'src/lib/permissionCatalog';
import type { PlaybookCaseView } from 'src/lib/playbookCaseNodes';
import {
  findCasePinnedFields,
  findCasePlaybookId,
  playbookCases,
} from 'src/lib/playbookCases';
import { playbooks } from 'src/lib/playbooks';
import { recordSessionCase } from 'src/lib/playbookSessionCase';

import {
  authorizeResource,
  makeItemRouteAuthorizer,
  type ResourceAccess,
} from './resourceAccess';
import { resourcePins } from './resourcePins';
import {
  assertServedActorItem,
  outsideServedActor,
  servedActor,
  servedListActor,
} from './servedActor';

/** Every `/playbooks/:playbook_id` route authorizes against the playbook's SRN. */
export const playbookAccess = makeItemRouteAuthorizer({
  findScope: playbooks.findScope,
  resourceType: 'playbook',
  shownBy: readsShowing({ module: 'playbooks', noun: 'Playbook' }),
  param: 'playbook_id',
  label: 'Playbook',
});

/** A playbook's cases: `…/playbook/<playbook_id>/playbook_case`. */
export const playbookCaseCollectionAccess = makeItemRouteAuthorizer({
  findScope: playbooks.findScope,
  resourceType: 'playbook_case',
  parentType: 'playbook',
  shownBy: readsShowing({ module: 'playbooks', noun: 'Playbook' }),
  param: 'playbook_id',
  label: 'Playbook',
});

/**
 * A case's own name under its playbook, which carries the project:
 * `…/playbook/<playbook_id>/playbook_case/<case_id>`.
 */
const authorizeCaseById = async (args: {
  ctx: Context;
  id: string;
  action: string;
  onDenied: 'hide' | 'refuse';
}): Promise<ResourceAccess> => {
  const playbookId = await findCasePlaybookId({ id: args.id });
  return authorizeResource({
    ctx: args.ctx,
    scope: playbookId ? await playbooks.findScope({ id: playbookId }) : null,
    resourceType: 'playbook_case',
    parent: playbookId ? { type: 'playbook', id: playbookId } : undefined,
    shownBy: readsShowing({ module: 'playbooks', noun: 'PlaybookCase' }),
    resourceId: args.id,
    label: 'Playbook case',
    action: args.action,
    onDenied: args.onDenied,
  });
};

type CaseAuthorize = (args: {
  ctx: Context;
  action: string;
}) => Promise<ResourceAccess>;

const caseAuthorizer: Record<
  'authorizeRead' | 'authorizeWrite',
  CaseAuthorize
> = {
  authorizeRead: (args) => {
    return authorizeCaseById({
      ...args,
      id: args.ctx.params.case_id,
      onDenied: 'hide',
    });
  },
  authorizeWrite: (args) => {
    return authorizeCaseById({
      ...args,
      id: args.ctx.params.case_id,
      onDenied: 'refuse',
    });
  },
};

const playbookCasePins = resourcePins({
  listOperation: 'listPlaybookCases',
});

/**
 * The case pins and the served actor ride on authorization, so no case route
 * can act without them: a case outside either is `404`.
 */
const pinnedCase = (authorize: CaseAuthorize): CaseAuthorize => {
  return async (args) => {
    const access = await authorize(args);
    if (playbookCasePins.isPinned(args.ctx) || servedActor(args.ctx)) {
      const id = args.ctx.params.case_id;
      const notFound = () => {
        return playbookCases.notFound(id);
      };
      const item = playbookCasePins.assertItem({
        ctx: args.ctx,
        item: await findCasePinnedFields({ id }),
        notFound,
      });
      assertServedActorItem({
        ctx: args.ctx,
        actorId: item.actor_id,
        notFound,
      });
    }
    return access;
  };
};

/** A session's tool call on a case makes it the one the session works on. */
const sessionCase = (authorize: CaseAuthorize): CaseAuthorize => {
  return async (args) => {
    const access = await authorize(args);
    const { authUser, params } = args.ctx;
    await recordSessionCase({
      generationId: authUser ? writingGenerationOf(authUser) : null,
      casePublicId: params.case_id,
    });
    return access;
  };
};

/**
 * The actor a case listing filters by: the served actor, else the
 * `?actor_id` pin. A pin naming another actor than the served one is refused.
 */
export const caseListActor = (ctx: Context): string | undefined => {
  return servedListActor({
    ctx,
    actorId: playbookCasePins.read(ctx, 'actor_id'),
  });
};

/**
 * Every `/playbook-cases/:case_id` route authorizes against the case's SRN and
 * honours its pins and the served actor. A session's tool call through one
 * names the case on its session.
 */
export const playbookCaseAccess = {
  authorizeRead: sessionCase(pinnedCase(caseAuthorizer.authorizeRead)),
  authorizeWrite: sessionCase(pinnedCase(caseAuthorizer.authorizeWrite)),
};

/**
 * Whether the caller may read a case, by the same checks `GET` of it makes; a
 * case the caller cannot read is one it cannot bind.
 */
export const caseReadableBy = (ctx: Context) => {
  return async (casePublicId: string): Promise<boolean> => {
    if (
      servedActor(ctx) &&
      outsideServedActor({
        ctx,
        actorId: (await findCasePinnedFields({ id: casePublicId }))?.actor_id,
      })
    ) {
      return false;
    }
    return authorizeCaseById({
      ctx,
      id: casePublicId,
      action: 'playbooks:GetPlaybookCase',
      onDenied: 'hide',
    }).then(
      () => {
        return true;
      },
      (error: unknown) => {
        if (error instanceof DomainError) return false;
        throw error;
      }
    );
  };
};

const MISSING_ACTION = 'playbooks:GetPlaybookCaseMissing';

/**
 * The `view` a call that changes a case asks for. `changes` answers `next`,
 * what the missing read does, so it takes that action too, refused here
 * before anything is written.
 */
export const authorizeCaseView = async (args: {
  ctx: Context;
  authorizeWrite: CaseAuthorize;
}): Promise<PlaybookCaseView> => {
  const body = args.ctx.request.body as Record<string, unknown>;
  if (body.view !== 'changes') return 'case';
  await args.authorizeWrite({ ctx: args.ctx, action: MISSING_ACTION });
  return 'changes';
};

/**
 * Refuses the `changes` view of a case a create returned instead of making:
 * the collection's grant decided the call, and a policy may deny that case.
 */
export const authorizeReusedCaseView = async (args: {
  ctx: Context;
  id: string;
  view: PlaybookCaseView;
}): Promise<void> => {
  if (args.view === 'case') return;
  await authorizeCaseById({
    ctx: args.ctx,
    id: args.id,
    action: MISSING_ACTION,
    onDenied: 'refuse',
  });
};
