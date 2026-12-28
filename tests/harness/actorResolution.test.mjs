import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

/**
 * An actor joined into another stays as a signpost, and its id names the actor
 * it leads to wherever it is still held. `lib/actorResolution.ts` answers that
 * for a row, and `lib/actorAuthority.ts` for stored authority and tool context:
 * a lookup outside them reads the signpost instead of the person's actor.
 */

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const RESOLVER = 'lib/actorResolution.ts';

/** File → why it reads an actor by the very id it is given. */
const READS_THE_ROW_ITSELF = {
  'lib/actorIssuer.ts':
    "a token names its actor, so one of a joined actor's is refused",
  'lib/actorUnionMoves.ts': 'locks both rows of a union',
  'lib/playbookTurnContext.ts': 'compares with an id already resolved',
};

/** File → what it takes from a stored authority that no union moves. */
const READS_HISTORY = {
  'lib/actorAuthority.ts': 'the reader every other use goes through',
  'lib/decisionSelfAnswer.ts': 'which work asked',
  'lib/embeddingAdmission.ts': 'the principal that started the work',
  'lib/generationMapper.ts': 'whom it acted for, as recorded',
  'lib/memoryRuleFiring.ts': 'whom the turn acted for, as recorded',
  'lib/taskSearchIndex.ts': 'the principal that wrote the task',
  'lib/toolCallRunsAs.ts': 'whom the proposing turn ran as',
  'lib/triggerFirings.ts': 'whom it acted for, as recorded',
};

/** The source from `from` up to the bracket that closes the one it opens on. */
const bracketed = (source, from) => {
  let depth = 0;
  for (let i = from; i < source.length; i += 1) {
    if ('({['.includes(source[i])) depth += 1;
    if (')}]'.includes(source[i])) depth -= 1;
    if (depth === 0 && ')}]'.includes(source[i])) {
      return source.slice(from, i + 1);
    }
  }
  return source.slice(from);
};

/** The object literal around `index`. */
const literalAround = (source, index) => {
  let depth = 0;
  for (let i = index; i >= 0; i -= 1) {
    if (source[i] === '}') depth += 1;
    if (source[i] === '{') {
      if (depth === 0) return bracketed(source, i);
      depth -= 1;
    }
  }
  return '';
};

const NAMES = /\bpublicId:|\bpublic_id\b/;

/** Whether a call of `db.Actor` selects by public id, or by what it hides. */
const selectsById = ({ method, call }) => {
  const reads = /^(?:find|count)/.test(method) && method !== 'findByPk';
  const where = call.match(/\bwhere(?::|,|\s*\})/);
  if (!reads || !where) return false;
  if (where[0] !== 'where:') return true;
  const start = call.indexOf('{', where.index);
  return NAMES.test(bracketed(call, start));
};

const includesById = (literal) => {
  const where = literal.match(/\bwhere: \{[^}]*\}/);
  return where !== null && NAMES.test(where[0]);
};

/** The actor lookups by public id in a source, and the model given away. */
export const lookupsIn = (source) => {
  return [
    ...[...source.matchAll(/\bdb\.Actor\.(\w+)\(/g)]
      .map((match) => {
        const open = match.index + match[0].length - 1;
        return { method: match[1], call: bracketed(source, open) };
      })
      .filter(selectsById)
      .map(({ method }) => {
        return `db.Actor.${method}`;
      }),
    ...[...source.matchAll(/\bmodel:\s*db\.Actor\b/g)]
      .filter((match) => {
        return includesById(literalAround(source, match.index));
      })
      .map(() => {
        return 'include of db.Actor';
      }),
    ...(source.match(/return db\.Actor;|\$actor\.public_?[iI]d\$/g) ?? []),
  ];
};

const sources = new Map(
  fs
    .readdirSync(srcDir, { recursive: true })
    .filter((entry) => {
      return entry.endsWith('.ts');
    })
    .map((entry) => {
      return entry.split(path.sep).join('/');
    })
    .sort()
    .map((entry) => {
      const text = fs.readFileSync(path.join(srcDir, entry), 'utf-8');
      return [entry, stripComments(text)];
    })
);

const filesWhere = (matches) => {
  return [...sources].flatMap(([file, source]) => {
    return matches(source) ? [file] : [];
  });
};

describe('an actor by its public id', () => {
  test('the matcher sees each way to look one up', () => {
    const seen = (source) => {
      return lookupsIn(source).length;
    };
    assert.equal(seen('db.Actor.findOne({ where: { publicId: id } })'), 1);
    assert.equal(seen('db.Actor.count({ where: { a: [1], publicId } })'), 0);
    assert.equal(seen('db.Actor.findAll({ where, limit })'), 1);
    assert.equal(
      seen("[{ model: db.Actor, as: 'actor', where: { publicId: id } }]"),
      1
    );
    assert.equal(seen('() => { return db.Actor; }'), 1);
    assert.equal(seen("{ '$actor.public_id$': id }"), 1);
    assert.equal(
      seen("db.Actor.findOne({ where: { id }, attributes: ['publicId'] })"),
      0
    );
  });

  test('is looked up only by the resolver', () => {
    const lookups = filesWhere((source) => {
      return lookupsIn(source).length > 0;
    });
    assert.deepEqual(
      lookups,
      [...Object.keys(READS_THE_ROW_ITSELF), RESOLVER].sort(),
      `Look an actor up through ${RESOLVER} (findActor, currentActorId).`
    );
  });

  // A router reads a path's ids as it matches, so one rewritten inside it is
  // still checked as it was sent.
  test('is resolved in a request before its route is matched', () => {
    const app = sources.get('app.ts');
    const at = app.indexOf('.use(currentActorsMiddleware)');
    assert.notEqual(at, -1);
    assert.ok(at < app.indexOf('.use(restRouter.routes())'));
  });
});

describe('an actor inside stored work', () => {
  test('is read through the reader that resolves it', () => {
    assert.deepEqual(
      filesWhere((source) => {
        return /\bparseWorkAuthority\(/.test(source);
      }),
      Object.keys(READS_HISTORY).sort(),
      'Read a stored authority with readWorkAuthority (lib/actorAuthority.ts).'
    );
  });
});
