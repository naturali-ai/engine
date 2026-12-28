import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const CHOKEPOINT = 'lib/actorGroupContext.ts';

const sources = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  })
  .sort()
  .map((file) => {
    return {
      file,
      source: stripComments(fs.readFileSync(path.join(srcDir, file), 'utf-8')),
    };
  });

const filesMatching = (pattern) => {
  return sources
    .filter(({ source }) => {
      return pattern.test(source);
    })
    .map(({ file }) => {
      return file;
    });
};

/**
 * What an actor is in a group, and what the group's policies allow it, is
 * read in one module, live: a second reader could keep a removed member's
 * grants, or skip the group's cap.
 */
describe('actor group chokepoint', () => {
  test('only the chokepoint and the resource itself read a membership', () => {
    assert.deepEqual(filesMatching(/\bdb\.ActorGroupMember\b/), [
      CHOKEPOINT,
      'lib/actorGroupMembers.ts',
      'lib/actorGroups.ts',
    ]);
  });

  test('only the chokepoint turns a group into policies', () => {
    assert.deepEqual(filesMatching(/carrier:\s*'actorGroup(Member)?'/), [
      CHOKEPOINT,
    ]);
  });

  test("a group's cap is read at the one place caps are", () => {
    assert.deepEqual(filesMatching(/\bactorGroupBound\(/), [
      'middleware/authTerms.ts',
    ]);
  });

  test("a deployment's action reads the served actor's role in one place", () => {
    assert.deepEqual(filesMatching(/\bactorGroupRoleAllows\(/), [
      'lib/iamCheck.ts',
    ]);
    assert.deepEqual(filesMatching(/\bcheckIamPermission\(/), [
      'rest/v1/iam.ts',
    ]);
  });

  test('only the chokepoint refuses a call for its group', () => {
    assert.deepEqual(
      filesMatching(
        /DomainError\(\s*'ACTOR_GROUP_(MEMBERSHIP_REQUIRED|MISMATCH)'/
      ),
      [CHOKEPOINT]
    );
  });

  test('every generation passes the group its turn acts in', () => {
    assert.deepEqual(filesMatching(/\bwithTurnActorGroup\(/), [
      'lib/agentGeneration.ts',
    ]);
    const { source } = sources.find(({ file }) => {
      return file === 'lib/agentGeneration.ts';
    });
    const gate = source.indexOf('await gateGenerationStart(');
    const group = source.indexOf('withTurnActorGroup(');
    assert.ok(group !== -1 && group < gate, 'the group is resolved first');
  });
});
