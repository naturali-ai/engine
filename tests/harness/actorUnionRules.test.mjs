import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ACTOR_UNION_RULES,
  INDIRECT_ACTOR_REFERENCES,
  QUEUED_ACTOR_REFERENCES,
} from '../../packages/server/src/lib/actorUnionRules.ts';
import { registeredColumns } from './actorReferences.test.mjs';
import { stripComments } from './sourceText.mjs';

/**
 * Joining an actor into another moves a person's data and cannot be undone, so
 * every column that may name an actor states what the union does to it
 * (`lib/actorUnionRules.ts`): those that name one by themselves, and those that
 * hold its id inside a value, a key or a principal.
 */

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const modelsDir = path.join(repoRoot, 'packages/postgresdb/src/models');
const libDir = path.join(repoRoot, 'packages/server/src/lib');

/** The names a column that holds an actor's id inside something goes by. */
const MAY_NAME_AN_ACTOR =
  /^(?!\w*(?:Type|Schema)$)(?:.*)(?:subject|authority|toolcontext|principal|onbehalfof|observer|assignee|payload|pendingstate|(?<!\w)turn$|scoperef|systemtags|caller|by$|payerkey|tokey|(?<!\w)state$|(?<!\w)input$|metadata|(?<!\w)config$|detail|evidence|(?<!\w)(?:resourceid|document|key|owner)$)/i;

const PLAIN = /^(?:number|boolean|Date|'[^']*'(?: \| '[^']*')*)(?: \| null)?$/;

/** Columns that go by such a name and hold no actor, each with what it holds. */
const NAMES_NO_ACTOR = {
  '*.config': 'a definition its author wrote',
  '*.systemTags': 'tags of the server’s that name no actor',
  '*.toolContext': 'a bag its ingress stripped of the actor',
  'ChannelConversation.state': 'the platform’s own',
  'ChannelDelivery.payload': 'the message sent',
  'CollectionItem.key': 'the caller’s key',
  'Decision.evidence': 'what the asker showed',
  'Eval.evidence': 'a setting',
  'Eval.groupBy': 'a setting',
  'OauthPendingAuthorization.approvalSubject': 'a user',
  'OauthPendingAuthorization.state': 'a nonce of the client’s',
  'OauthRefreshToken.subject': 'a user',
  'Observation.observerCommitment': 'a salted digest',
  'Observation.observerKind': 'a kind of credential',
  'Observation.observerSalt': 'a salt',
  'ObservationStream.subject': 'what is observed, in the caller’s words',
  'Formation.resolvedMetadata': 'a template’s, resolved',
  'Guardrail.document': 'a definition its author wrote',
  'Quota.excludeProviderSystemTags': 'tags of a provider',
  'Quota.providerSystemTags': 'tags of a provider',
  'Share.resourceId': 'a shared resource; an actor is not shareable',
  'SpendBinding.chargesProviderSystemTags': 'tags of a provider',
  'Supervision.subject': 'what is supervised, in the caller’s words',
  'SupervisionKindVersion.key': 'the kind’s key',
  'SupervisionWatch.subject': 'what is supervised, in the caller’s words',
  'WebhookDelivery.payload': 'an event as it was sent',
  'QuotaUnitReport.key': 'the app’s id of what the units are of, never read',
};

/** Each `Model.column` that may name an actor inside what it holds. */
export const suspectColumns = (modelSources) => {
  return Object.entries(modelSources)
    .flatMap(([model, source]) => {
      return [
        ...stripComments(source).matchAll(/declare (\w+)\??:\s*([^;]+);/g),
      ]
        .filter(([, column, type]) => {
          const isRelation = /^[A-Z]\w*(?:\[\])?(?: \| null)?$/.test(type);
          return (
            MAY_NAME_AN_ACTOR.test(column) &&
            !PLAIN.test(type) &&
            !(isRelation && type.replace(/\W.*$/, '') in modelSources)
          );
        })
        .map(([, column]) => {
          return `${model}.${column}`;
        });
    })
    .sort();
};

/** The entry of `rules` for a column: its own, or one its name shares. */
const ruleOf = (rules, place) => {
  const column = place.split('.')[1];
  return [
    place,
    `*.${column}`,
    ...(/PrincipalId$/i.test(column) ? ['*PrincipalId'] : []),
  ].find((key) => {
    return Object.hasOwn(rules, key);
  });
};

const modelSources = Object.fromEntries(
  fs
    .readdirSync(modelsDir)
    .filter((file) => {
      return file.endsWith('.ts') && file !== 'index.ts';
    })
    .map((file) => {
      return [
        file.replace(/\.ts$/, ''),
        fs.readFileSync(path.join(modelsDir, file), 'utf-8'),
      ];
    })
);

const suspects = suspectColumns(modelSources);

/** A column's rule; one stated for it outranks one for every model. */
const answerOf = (place) => {
  const stated = ruleOf(INDIRECT_ACTOR_REFERENCES, place);
  const none = ruleOf(NAMES_NO_ACTOR, place);
  return (
    [stated, none].find((key) => {
      return key === place;
    }) ??
    stated ??
    none
  );
};

/** Every `.ts` file of `lib`, comments dropped, by its path there. */
const libSources = Object.fromEntries(
  fs
    .readdirSync(libDir, { recursive: true })
    .filter((file) => {
      return file.endsWith('.ts');
    })
    .map((file) => {
      return [
        file,
        stripComments(fs.readFileSync(path.join(libDir, file), 'utf-8')),
      ];
    })
);

/** Each queue `source` declares, and the constant it is declared as. */
export const declaredQueues = (source) => {
  return [
    ...source.matchAll(
      /(?:const (\w+) = |return )\{(?:(?!\bconst \w+ = )[\s\S])*?\} satisfies Queue\b|const (\w+): Queue = \{[\s\S]*?\n\s*\}/g
    ),
  ].map(([declaration, satisfied, typed]) => {
    const named = /\bname: (?:'([^']+)'|`(\w+)\$\{[^`]*`|(\w+))/.exec(
      declaration
    );
    assert.ok(named, `a queue whose name is not read: ${declaration}`);
    const [, literal, prefix, constant] = named;
    const name =
      literal ??
      (prefix
        ? `${prefix}*`
        : new RegExp(`const ${constant} = '([^']+)'`).exec(source)?.[1]);
    assert.ok(name, `a queue whose name is not read: ${declaration}`);
    return { name, constant: satisfied ?? typed ?? null };
  });
};

const queues = Object.values(libSources).flatMap(declaredQueues);

/** The queues a file fills whose code speaks of an actor. */
const filledBesideAnActor = (source) => {
  if (!/\bactor/i.test(source.replace(/^import[\s\S]*?;$/gm, ''))) return [];
  return [...source.matchAll(/\benqueue(?:Many)?\(\{\s*queue: (\w+)/g)].flatMap(
    ([, constant]) => {
      return queues.filter((queue) => {
        return queue.constant === constant;
      });
    }
  );
};

describe('what a union does to what each queue holds', () => {
  test('is stated for every queue, and for none that is gone', () => {
    assert.ok(queues.length > 20);
    assert.deepEqual(
      Object.keys(QUEUED_ACTOR_REFERENCES).sort(),
      queues
        .map(({ name }) => {
          return name;
        })
        .sort(),
      'State its rule in lib/actorUnionRules.ts.'
    );
  });

  test('is not “none” where the code that fills it speaks of an actor', () => {
    assert.deepEqual(
      Object.values(libSources)
        .flatMap(filledBesideAnActor)
        .map(({ name }) => {
          return name;
        })
        .filter((name) => {
          return QUEUED_ACTOR_REFERENCES[name]?.does === 'none';
        }),
      []
    );
  });

  test('a new queue is found, however its name is written', () => {
    const found = declaredQueues(`
      const NAME = 'widget_notices';
      export const widgetNotices = { name: NAME, attempts: 1 } satisfies Queue;
      export const widgets: Queue = {
        name: 'widgets',
      };
    `);
    assert.deepEqual(found, [
      { name: 'widget_notices', constant: 'widgetNotices' },
      { name: 'widgets', constant: 'widgets' },
    ]);
  });
});

describe('what a union does to each column that names an actor', () => {
  test('is stated for every reference, in both shapes', () => {
    const registry = fs.readFileSync(
      path.join(libDir, 'actorReferences.ts'),
      'utf-8'
    );
    assert.deepEqual(
      Object.keys(ACTOR_UNION_RULES).sort(),
      registeredColumns(registry)
    );
    for (const rule of Object.values(ACTOR_UNION_RULES)) {
      assert.deepEqual(Object.keys(rule).sort(), ['accounts', 'chat']);
    }
  });

  test('is stated for every column that may hold its id inside', () => {
    assert.deepEqual(
      suspects.filter((place) => {
        return !answerOf(place);
      }),
      [],
      'State its rule in lib/actorUnionRules.ts, or here that it names none.'
    );
  });

  test('is stated for no column that is gone', () => {
    const used = new Set(suspects.map(answerOf));
    assert.deepEqual(
      [
        ...Object.keys(INDIRECT_ACTOR_REFERENCES),
        ...Object.keys(NAMES_NO_ACTOR),
      ].filter((key) => {
        return !used.has(key);
      }),
      []
    );
  });

  test('a new column that may hold one is found', () => {
    const found = suspectColumns({
      Widget: `
        declare authority: object | null;
        declare openedByPrincipalId: string | null;
        declare label: string;
        declare maxInput: number;
      `,
    });
    assert.deepEqual(found, ['Widget.authority', 'Widget.openedByPrincipalId']);
    assert.equal(answerOf('Widget.handledSubject'), undefined);
  });
});
