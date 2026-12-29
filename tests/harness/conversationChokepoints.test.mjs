import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

/** Source with comments dropped, so prose naming a symbol is not a hit. */
const code = (file) => {
  return stripComments(fs.readFileSync(file, 'utf-8'));
};

const sourceFiles = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  });

const filesMatching = (pattern) => {
  return sourceFiles
    .filter((entry) => {
      return pattern.test(code(path.join(srcDir, entry)));
    })
    .sort();
};

/**
 * Where a message lands in a conversation is answered once per question:
 * `insertMessage` takes a position under the conversation's lock, so writes
 * never race on one, `writeMessageRows` holds the documents a row names
 * against a delete, and `storeResumedConversationTurn` places a turn resumed
 * through tool outputs, whichever route resumed it.
 */
describe('conversation chokepoints', () => {
  test('a message row is written only by writeMessageRows, which holds the documents it names', () => {
    const insert =
      /ConversationMessage\.(create|bulkCreate|upsert|insertOrUpdate)\(|INSERT\s+INTO\s+"?conversation_messages\b/gi;
    assert.deepEqual(filesMatching(new RegExp(insert.source, 'i')), [
      'lib/conversationMessageWrites.ts',
    ]);

    const source = code(path.join(srcDir, 'lib/conversationMessageWrites.ts'));
    const helper = source.match(
      /export const writeMessageRows = [\s\S]*?\n};\n/
    )?.[0];
    assert.ok(helper, 'writeMessageRows is defined');
    assert.match(helper, /lock: args\.transaction\.LOCK\.KEY_SHARE/);
    assert.equal(source.match(insert)?.length, 1);
    assert.equal(helper.match(insert)?.length, 1);
  });

  test('a conversation or its messages are deleted only through conversationTurnDocuments', () => {
    assert.deepEqual(
      filesMatching(
        /\b(Conversation|ConversationMessage|conversation|message)\.destroy\(/
      ),
      [
        'lib/conversationTurnDocuments.ts',
        // A project delete takes every document in the project with it.
        'lib/projectDependents.ts',
      ]
    );
  });

  test('a conversation row is written only by createConversation and createSessionWithConversation', () => {
    assert.deepEqual(
      filesMatching(/\bConversation\.(create|bulkCreate|upsert)\(/),
      ['lib/conversations.ts', 'lib/sessionTransaction.ts']
    );
  });

  test("a session row is written only with its conversation, which carries the session's actor", () => {
    assert.deepEqual(filesMatching(/\bSession\.(create|bulkCreate|upsert)\(/), [
      'lib/sessionTransaction.ts',
    ]);
  });

  test('a session is opened only by openSession, which decides its actor and group', () => {
    assert.deepEqual(filesMatching(/\bcreateSessionWithConversation\(/), [
      'lib/sessionTransaction.ts',
    ]);
    assert.deepEqual(filesMatching(/\bopenSession\(/), [
      'lib/sessionCreate.ts',
      'lib/sessionFork.ts',
    ]);
  });

  test('a generated turn is stored only inside conversationGeneration', () => {
    assert.deepEqual(filesMatching(/\bstoreGeneratedTurn\b/), [
      'lib/conversationGeneration.ts',
    ]);
  });
});

/**
 * Every transaction-scoped advisory lock keys on a namespace from one registry,
 * so two kinds of row never contend on one id.
 */
describe('advisory locks', () => {
  test('are taken only through lockForTransaction', () => {
    assert.deepEqual(filesMatching(/pg_advisory_xact_lock/), [
      'lib/advisoryLocks.ts',
      // Keys on two row ids, (agent, actor), rather than a namespace and one.
      'lib/sessionTransaction.ts',
    ]);
  });
});
