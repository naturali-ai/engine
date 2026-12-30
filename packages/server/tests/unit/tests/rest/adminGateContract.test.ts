import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * `requireAdmin` exists because a bare `ctx.authUser.role !== 'admin'`
 * comparison bypasses `isAllowed`/`resolveProjectIds`, and therefore bypasses
 * `recordAuthorizationDecision` — so a route built on the bare comparison makes
 * an authorization decision that nothing downstream can see.
 *
 * `policies.ts` and `users.ts` both *imported* `requireAdmin`, used it on their
 * write routes, and hand-rolled the comparison on their reads. That
 * within-file split is what made the helper look optional to the next reader,
 * and it is the reason this check is static: the two forms return the same
 * status for the same caller, so every behavioural test of those routes passed
 * either way.
 *
 * Only the *gate* shape is flagged — a role comparison that answers `403`. A
 * role comparison that selects a broader query instead (`apiKeys.ts` showing an
 * admin every key rather than only their own) decides scope, not access, and is
 * deliberately left alone.
 */

const ROUTES_DIR = join(__dirname, '../../../../src/rest/v1');

/**
 * A role comparison, and the `403` it answers with, within a few lines.
 *
 * Both denial forms count: a manual `ctx.status = 403` and
 * `throw new DomainError('FORBIDDEN', …)`. Matching one alone would leave the
 * check passing vacuously — green because the spelling it hunts for appears
 * nowhere, not because no route hand-rolls the gate.
 */
const HAND_ROLLED_GATE =
  /role\s*!==\s*'admin'[\s\S]{0,120}?(?:ctx\.status = 403|DomainError\(\s*'FORBIDDEN')/g;

/**
 * A refusal decided by `unrestricted` or `operator` is no policy's: it answers
 * `adminCredentialRequired`, never `callerDenied`, whose message blames the
 * caller's policies and whose hint grants what no policy can.
 */
const POLICY_BLAMED_GATE =
  /authUser\.(?:unrestricted|operator)\b[\s\S]{0,300}?(?:callerDenied|adminCredentialRequired)\(/g;

const SRC_DIR = join(__dirname, '../../../../src');

test('no gate on an admin credential blames a policy', () => {
  const offenders: string[] = [];
  let gates = 0;

  for (const entry of readdirSync(SRC_DIR, {
    recursive: true,
    encoding: 'utf-8',
  })) {
    if (!entry.endsWith('.ts')) continue;

    const source = readFileSync(join(SRC_DIR, entry), 'utf-8');
    for (const match of source.matchAll(POLICY_BLAMED_GATE)) {
      gates += 1;
      if (match[0].endsWith('adminCredentialRequired(')) continue;
      const line = source.slice(0, match.index).split('\n').length;
      offenders.push(`${entry}:${line}`);
    }
  }

  expect(offenders).toEqual([]);
  expect(gates).toBeGreaterThan(0);
});

test('no route hand-rolls the admin gate', () => {
  const offenders: string[] = [];

  for (const entry of readdirSync(ROUTES_DIR)) {
    // `helpers.ts` is where the gate — and its audit record — lives.
    if (!entry.endsWith('.ts') || entry === 'helpers.ts') continue;

    const source = readFileSync(join(ROUTES_DIR, entry), 'utf-8');
    for (const match of source.matchAll(HAND_ROLLED_GATE)) {
      const line = source.slice(0, match.index).split('\n').length;
      offenders.push(`${entry}:${line}`);
    }
  }

  expect(offenders).toEqual([]);
});
