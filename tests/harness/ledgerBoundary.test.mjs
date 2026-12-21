import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcDir = path.join(repoRoot, 'packages/server/src');

const serverFiles = fs
  .readdirSync(srcDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  })
  .map((entry) => {
    return entry.split(path.sep).join('/');
  })
  .sort();

const sourceOf = (entry) => {
  return stripComments(fs.readFileSync(path.join(srcDir, entry), 'utf-8'));
};

/** The ledgers lib: the only code that reads or writes a ledger row. */
const isLedgerLib = (entry) => {
  return /^lib\/ledger[A-Za-z]*\.ts$/.test(entry);
};

/**
 * A model accessed on `db` or imported from the models package, or a ledger
 * table named in SQL. `projectDependents.ts` names `'Ledger'` as a string for
 * the project delete, which this does not count.
 */
const ledgerStorageHits = (source) => {
  const modelImports = [
    ...source.matchAll(
      /import\s+(?:type\s+)?{([^}]*)}\s+from\s+'@naturali\/engine-postgresdb'/g
    ),
  ].flatMap(([, names]) => {
    return [...names.matchAll(/\bLedger(?:Account|Entry|Transfer)?\b/g)];
  });
  return [
    ...source.matchAll(/\bdb\.Ledger\w*/g),
    ...source.matchAll(/\bledger_(?:accounts|entries|transfers)\b/g),
    ...source.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+"?ledgers\b/gi),
    ...modelImports,
  ].map((match) => {
    return match[0];
  });
};

/** The specifiers a source imports from, resolved against `src/`. */
const importedModules = (entry, source) => {
  return [...source.matchAll(/from\s+'([^']+)'/g)].map(([, specifier]) => {
    if (specifier.startsWith('src/')) return specifier.slice(4);
    if (!specifier.startsWith('.')) return specifier;
    return path.posix.join(path.posix.dirname(entry), specifier);
  });
};

const importers = (module) => {
  return serverFiles.filter((entry) => {
    return importedModules(entry, sourceOf(entry)).includes(module);
  });
};

/** `<file>: <hit>` for each ledger storage access in `entry`. */
const storageHitsOf = (entry) => {
  return ledgerStorageHits(sourceOf(entry)).map((hit) => {
    return `${entry}: ${hit}`;
  });
};

describe('ledger storage', () => {
  test('the matcher sees a model access and a table name', () => {
    assert.deepEqual(
      ledgerStorageHits(
        "import { LedgerTransfer } from '@naturali/engine-postgresdb'; db.LedgerEntry.findAll(); sql`SELECT * FROM ledger_accounts JOIN ledgers`"
      ),
      ['db.LedgerEntry', 'ledger_accounts', 'JOIN ledgers', 'LedgerTransfer']
    );
  });

  test('only the ledgers lib reads or writes ledger rows', () => {
    const offenders = serverFiles
      .filter((entry) => {
        return !isLedgerLib(entry);
      })
      .flatMap(storageHitsOf);
    assert.deepEqual(
      offenders,
      [],
      'Read and write ledgers through src/lib/ledger*.ts.'
    );
  });
});

/** File → why it may debit an account below its floor. */
const INTERNAL_CALLERS = {
  'lib/actorSpendBindingCharges.ts':
    "charges an actor's usage already metered, which a floor cannot refuse",
  'lib/spendBindingCharges.ts':
    'charges usage already metered, which a floor cannot refuse',
};

describe('spend bindings', () => {
  test('hold no ledger code: every ledger read and write is the ledgers lib', () => {
    const bindingFiles = serverFiles.filter((entry) => {
      return /^lib\/(?:actorS|s)pendBinding\w*\.ts$/.test(entry);
    });
    assert.ok(bindingFiles.length > 0);
    for (const entry of bindingFiles) {
      assert.deepEqual(ledgerStorageHits(sourceOf(entry)), [], entry);
    }
  });
});

describe('below-floor transfers', () => {
  test('only the public transfers and the internal entry call the writer', () => {
    assert.deepEqual(importers('lib/ledgerTransferWrite'), [
      'lib/ledgerInternal.ts',
      'lib/ledgerTransfers.ts',
    ]);
  });

  test('only a listed server-side caller reaches the internal entry', () => {
    assert.deepEqual(
      importers('lib/ledgerInternal'),
      Object.keys(INTERNAL_CALLERS).sort(),
      'Add a caller to INTERNAL_CALLERS with why it may debit below the floor; never a route or tool.'
    );
  });

  test('the allow_below_min mode is named only by the ledgers lib', () => {
    const naming = serverFiles.filter((entry) => {
      return sourceOf(entry).includes("'allow_below_min'");
    });
    assert.deepEqual(naming, [
      'lib/ledgerInternal.ts',
      'lib/ledgerTransferDrafts.ts',
      'lib/ledgerTransfers.ts',
    ]);
  });

  test("a caller's transfer takes its floor mode only from its own flag", () => {
    const source = sourceOf('lib/ledgerTransfers.ts');
    const floors = [...source.matchAll(/floor:\s*([^,\n]+)/g)].map((m) => {
      return m[1];
    });
    assert.ok(floors.length > 0);
    assert.deepEqual([...new Set(floors)], ['floorOf(body)']);
    assert.match(
      source,
      /allow_below_min_balance === true \? 'allow_below_min' : 'enforce'/
    );
  });

  test('the transfer routes ask the overdraw action for a flagged write', () => {
    assert.match(
      sourceOf('rest/v1/ledgerTransfers.ts'),
      /'ledgers:OverdrawLedgerAccount'/
    );
  });
});
