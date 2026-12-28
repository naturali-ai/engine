import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { stripComments } from './sourceText.mjs';
import { parseSource, ts } from './typescript.mjs';

const serverDir = fileURLToPath(
  new URL('../../packages/server/src', import.meta.url)
);

/** Each write of what a supervision keeps, and the one module that makes it. */
const WRITERS = {
  'ActionStop.create': 'lib/actionStops.ts',
  'ActionStop.update': 'lib/actionStops.ts',
  'LegalHold.create': 'lib/legalHolds.ts',
  'LegalHold.update': 'lib/legalHolds.ts',
  'Observation.create': 'lib/observationWrite.ts',
  'Observation.update': 'lib/supervisionErasure.ts',
  'ObservationStream.create': 'lib/observationWrite.ts',
  'ObservationStream.update': 'lib/supervisionErasure.ts',
  'Supervision.create': 'lib/supervisionCreate.ts',
  'Supervision.update': 'lib/supervisionErasure.ts',
  'SupervisionKindVersion.create': 'lib/supervisionKinds.ts',
  'SupervisionRecord.create': 'lib/supervisionEvents.ts',
  'SupervisionRecord.update': 'lib/supervisionErasure.ts',
  'SupervisionWatch.bulkCreate': 'lib/supervisionCreate.ts',
  'SupervisionWatch.destroy': 'lib/supervisionErasure.ts',
  'UPDATE observation_streams': 'lib/supervisionDue.ts',
  'UPDATE supervisions': 'lib/supervisionDue.ts',
};

/** Who hands a model on: to delete a project, and to weigh what it keeps. */
const HANDLERS = ['lib/projectDependents.ts', 'lib/usageRecordFootprint.ts'];

const MODEL =
  /^(?:ActionStop|LegalHold|Observation(?:Stream)?|Supervision(?:KindVersion|Record|Watch)?)$/;

const SQL_WRITE =
  /\b(INSERT\s+INTO|UPDATE|DELETE\s+FROM|MERGE\s+INTO|TRUNCATE|COPY)\s+(?:ONLY\s+|TABLE\s+)?"?((?:action_stop|legal_hold|observation(?:_stream)?|supervision(?:_kind_version|_record|_watche)?)s)\b/gi;

const READS = new Set(['count', 'findAll', 'findByPk', 'findOne']);

/** The model that a node hands on, unless a page of it is read or locked. */
const handedOn = ({ node, parent }) => {
  if (ts.isPropertyAccessExpression(node)) {
    const isPage =
      ts.isPropertyAssignment(parent) &&
      ['model', 'of'].includes(parent.name.text);
    return isPage ? undefined : node.name.text;
  }
  if (ts.isBindingElement(node)) return (node.propertyName ?? node.name)?.text;
  const isKey =
    ts.isElementAccessExpression(parent) || ts.isArrayLiteralExpression(parent);
  return isKey && ts.isStringLiteralLikeNode(node) ? node.text : undefined;
};

/** Each write of those tables, and each model of theirs that is handed on. */
const usesOf = ({ entry, source }) => {
  const writes = [...stripComments(source).matchAll(SQL_WRITE)].map(
    ([, verb, table]) => {
      return `${verb.replace(/\s+/g, ' ').toUpperCase()} ${table}`;
    }
  );
  const handed = [];
  const visit = (node, parent) => {
    const model =
      ts.isPropertyAccessExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text;
    if (model && MODEL.test(model)) {
      if (!READS.has(node.name.text)) writes.push(`${model}.${node.name.text}`);
      return;
    }
    const other = handedOn({ node, parent });
    if (other && MODEL.test(other)) handed.push(other);
    node.forEachChild((child) => {
      visit(child, node);
    });
  };
  // To parse every module of the server would take seconds.
  if (/ActionStop|LegalHold|Observation|Supervision/.test(source)) {
    const root = parseSource({ file: entry, source });
    visit(root, root);
  }
  return { writes, handed };
};

test('the matcher sees a planted write, whatever its form', () => {
  const source = `
    import type { SupervisionRecord } from '@naturali/control';
    type Row = InstanceType<(typeof db)['SupervisionRecord']>;
    const row = await db.SupervisionRecord.findOne({ where });
    const page = await listPage({ model: db.SupervisionRecord });
    const held = { lock: { level, of: db.Supervision } };
    throw notFound({ noun: 'Supervision', id });
    // db.SupervisionRecord.create({}), or DELETE FROM supervisions
    sql\`SELECT * FROM supervisions FOR UPDATE\`;
    await db.SupervisionRecord.create({ record });
    await db.Supervision
      .findOrCreate({ where });
    const make = db.SupervisionRecord.bulkCreate;
    const { SupervisionRecord: Log, Generation } = db;
    const table = db.SupervisionWatch;
    await db['Observation'].create({});
    for (const name of ['ActionStop', 'Agent']) await db[name].destroy();
    sql\`insert into
      supervision_records (record) VALUES (1)\`;
    sql\`UPDATE ONLY "supervisions" SET held = false\`;
  `;
  assert.deepEqual(usesOf({ entry: 'lib/decisionLog.ts', source }), {
    writes: [
      'INSERT INTO supervision_records',
      'UPDATE supervisions',
      'SupervisionRecord.create',
      'Supervision.findOrCreate',
      'SupervisionRecord.bulkCreate',
    ],
    handed: [
      'SupervisionRecord',
      'SupervisionWatch',
      'Observation',
      'ActionStop',
    ],
  });
});

const modules = fs
  .readdirSync(serverDir, { recursive: true })
  .filter((entry) => {
    return entry.endsWith('.ts');
  })
  .sort()
  .map((entry) => {
    const source = fs.readFileSync(path.join(serverDir, entry), 'utf-8');
    return { entry, ...usesOf({ entry, source }) };
  });

test('each write of what they keep has one writer', () => {
  const writers = modules.flatMap(({ entry, writes }) => {
    return writes.map((write) => {
      return `${write}: ${entry}`;
    });
  });
  const listed = Object.entries(WRITERS).map(([write, entry]) => {
    return `${write}: ${entry}`;
  });
  assert.deepEqual([...new Set(writers)].sort(), listed);
});

test('nobody else hands on a model of theirs', () => {
  const handlers = modules.filter(({ handed }) => {
    return handed.length > 0;
  });
  assert.deepEqual(
    handlers.map(({ entry }) => {
      return entry;
    }),
    HANDLERS
  );
});
