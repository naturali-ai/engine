import { db } from 'src/db';
import { lockForTransaction } from 'src/lib/advisoryLocks';
import { sweepExpiredTraceContent } from 'src/lib/contentRetention';

import { captureEvents } from '../../fixtures/eventCapture';
import { decodeJwtClaims } from '../../fixtures/jwtClaims';
import { pollFor } from '../../fixtures/poll';
import {
  setupSupervisedProject,
  tablesWith,
} from '../../fixtures/supervisionContent';
import {
  auditOutside,
  conformanceKind,
  levelConfig,
  sendAsHost,
  setBehind,
} from '../../fixtures/supervisions';

/** The daily sweep, driven as its tick with the `now` of a later day. */

const DAY_MS = 24 * 60 * 60 * 1000;
const NAME = 'level';
const BY_SWEEP = {
  content_redacted_at: expect.any(String),
  content_redacted_by_principal_type: 'system',
  content_redacted_by_principal_id: 'retention_sweep',
  content_redacted_by_acts_for: null,
};
const KEPT = { content_redacted_at: null };

let world: Awaited<ReturnType<typeof setupSupervisedProject>>;
let projectId: string;

const get = (route: string, query?: object) => {
  return world.done(world.call('get', route, query));
};

const setWindow = async (days: number | null) => {
  await world.done(
    world.call('patch', `/projects/${projectId}`, {
      trace_content_retention_days: days,
    })
  );
};

/** What happened before this moment is past the window of one day. */
const sweepUpTo = async (moment: Date, batchLimit?: number) => {
  const now = new Date(moment.getTime() + DAY_MS);
  await sweepExpiredTraceContent({ now, batchLimit });
};

/** A moment after all that was recorded, and before what is recorded next. */
const moment = async (): Promise<Date> => {
  const [rows] = await db.sequelize.query(
    `SELECT clock_timestamp() + interval '2 milliseconds' AS at, pg_sleep(0.01)`
  );
  return (rows as { at: Date }[])[0].at;
};

const openShelf = async (subject: string) => {
  const id = String(decodeJwtClaims(world.adminToken).publicId);
  const { id: supervision } = await world.done(
    world.call('post', '/supervisions', {
      project_id: projectId,
      kind: { key: 'level', version: 1 },
      config: levelConfig({ subject, person: { type: 'user', id } }),
    })
  );
  return supervision as string;
};

const note = (args: { id: string; text: string; at: number }) => {
  const { id, text, at } = args;
  const event = { type: 'resolve', input: { note: text } };
  return world.done(world.send(id, { ...event, id: `${text}-event` }, at));
};

const level = (subject: string, count: number, more: object = {}) => {
  return world.observe(subject, {
    name: NAME,
    value: { level: count },
    ...more,
  });
};

/** The generations whose content is erased, of all it has. */
const erasedOf = async (id: string) => {
  const { data } = await get(`/supervisions/${id}/records`);
  const records = data as { content_redacted_at: string | null }[];
  return records.map((record) => {
    return record.content_redacted_at !== null;
  });
};

const exported = async (id: string): Promise<string> => {
  return (await world.call('get', `/supervisions/${id}/export`)).text;
};

beforeAll(async () => {
  world = await setupSupervisedProject('supervisionretention');
  ({ projectId } = world);
  await setWindow(1);
  await world.done(
    world.call('post', '/supervision-kinds', {
      project_id: projectId,
      content: conformanceKind('level'),
    })
  );
}, 60_000);

describe('a supervision past the window', () => {
  test('closed, is erased whole and says that it was', async () => {
    const secret = 'sentinel-closed';
    const id = await world.closed(`shelf:${secret}`, secret, secret);
    const cutoff = await moment();
    const events = await captureEvents({
      type: 'supervisions.content_purged',
      where: ({ resourceId }) => {
        return resourceId === id;
      },
      action: () => {
        return sweepUpTo(cutoff);
      },
      settle: true,
    });

    expect(await get(`/supervisions/${id}`)).toMatchObject({
      subject: null,
      config: null,
      ...BY_SWEEP,
    });
    const { data } = await get(`/supervisions/${id}/records`);
    expect(data).toEqual([
      expect.objectContaining(BY_SWEEP),
      expect.objectContaining(BY_SWEEP),
    ]);
    expect(await tablesWith(secret)).toEqual([]);
    expect(events).toHaveLength(1);
  });

  test('closed within it, keeps its last record and what it was given', async () => {
    const id = await openShelf('shelf:recent');
    await note({ id, text: 'recent', at: 0 });
    const cutoff = await moment();
    await world.done(world.send(id, { type: 'close' }, 1));
    await sweepUpTo(cutoff);

    expect(await erasedOf(id)).toEqual([true, false]);
    expect(await get(`/supervisions/${id}`)).toMatchObject({
      subject: 'shelf:recent',
      ...KEPT,
    });
    await world.done(world.call('delete', `/supervisions/${id}/content`));
    expect(await erasedOf(id)).toEqual([true, true]);
  });

  test('open, keeps what was decided within it', async () => {
    const id = await openShelf('shelf:window');
    await note({ id, text: 'aged', at: 0 });
    const cutoff = await moment();
    await note({ id, text: 'within', at: 1 });
    await note({ id, text: 'last', at: 2 });
    await sweepUpTo(cutoff);

    expect(await erasedOf(id)).toEqual([true, false, false]);
  });

  test('open, keeps all but its first records, and still decides', async () => {
    const id = await openShelf('shelf:open');
    await note({ id, text: 'sentinel-open', at: 0 });
    await note({ id, text: 'second', at: 1 });
    const before = await get(`/supervisions/${id}`);
    await sweepUpTo(await moment());

    expect(await get(`/supervisions/${id}`)).toEqual(before);
    expect(await erasedOf(id)).toEqual([true, false]);
    const { data } = await get(`/supervisions/${id}/records`);
    expect(data[0]).toMatchObject({
      generation: 1,
      event: { id: null, input: null, principal: null },
      memory: null,
      record: { generation: 1 },
      ...BY_SWEEP,
    });
    expect(await tablesWith('sentinel-open')).toEqual([]);

    await level('shelf:open', 9);
    expect(await sendAsHost({ id })).toMatchObject({
      record: { generation: 3 },
    });
    await sweepUpTo(await moment());
    expect(await erasedOf(id)).toEqual([true, true, false]);
  });

  test('is audited as far as it can be, here and outside', async () => {
    const id = await openShelf('shelf:audited');
    await note({ id, text: 'one', at: 0 });
    await note({ id, text: 'two', at: 1 });
    await sweepUpTo(await moment());

    const audit = await get(`/supervisions/${id}/audit`);
    expect(audit).toMatchObject({ verified: false, diverged: null });
    expect(audit.unverifiable).toContain(1);
    expect(await auditOutside(await exported(id))).toMatchObject({ code: 3 });

    await setBehind(`status = 'ACT'`, id);
    expect(await get(`/supervisions/${id}/audit`)).not.toMatchObject({
      diverged: null,
    });
  });

  test('refuses an event whose record is erased, sent again', async () => {
    const id = await openShelf('shelf:again');
    const again = { type: 'resolve', id: 'again', input: { note: 'again' } };
    const first = await world.done(world.send(id, again, 0));
    await note({ id, text: 'after', at: 1 });
    expect(await world.done(world.send(id, again, 0))).toEqual({
      ...first,
      replayed: true,
    });
    await sweepUpTo(await moment());

    expect(await world.refusal(world.send(id, again, 0))).toEqual({
      status: 409,
      code: 'SUPERVISION_STALE',
    });
    expect((await get(`/supervisions/${id}`)).generation).toBe(2);
    expect(await note({ id, text: 'next', at: 1 })).toMatchObject({
      record: { generation: 3 },
    });
  });

  test('keeps an action that may still be done, and what came after', async () => {
    const id = await openShelf('shelf:acting');
    await note({ id, text: 'before', at: 0 });
    await level('shelf:acting', 1);
    await sendAsHost({ id });
    await note({ id, text: 'later', at: 2 });
    const before = await get(`/supervisions/${id}`);
    expect(before.pending_action).toMatchObject({
      action: { reach: 20 },
    });
    await sweepUpTo(await moment());

    expect(await erasedOf(id)).toEqual([true, false, false]);
    expect(await get(`/supervisions/${id}`)).toEqual(before);
  });

  test('stays whole under a legal hold, and without a window', async () => {
    const id = await world.closed('shelf:held');
    const { id: reading } = await level('shelf:held', 1);
    const hold = await world.done(
      world.call('post', '/legal-holds', {
        project_id: projectId,
        reason: 'a lawsuit',
      })
    );
    const cutoff = await moment();
    await sweepUpTo(cutoff);
    expect(await get(`/supervisions/${id}`)).toMatchObject(KEPT);
    expect(await erasedOf(id)).toEqual([false, false]);
    await world.done(world.call('post', `/legal-holds/${hold.id}/release`));

    await setWindow(null);
    await sweepUpTo(cutoff);
    expect(await erasedOf(id)).toEqual([false, false]);
    expect(await get(`/observations/${reading}`)).toMatchObject(KEPT);

    await setWindow(1);
    await sweepUpTo(cutoff);
    expect(await get(`/supervisions/${id}`)).toMatchObject(BY_SWEEP);
    expect(await get(`/observations/${reading}`)).toMatchObject(BY_SWEEP);
  });

  test('waits for no project that is being deleted', async () => {
    const id = await world.closed('shelf:deleting');
    const next = await setupSupervisedProject('retentionnext');
    await next.done(
      next.call('patch', `/projects/${next.projectId}`, {
        trace_content_retention_days: 1,
      })
    );
    const other = await next.closed('shelf:next');
    const cutoff = await moment();
    const project = await db.Project.findOne({
      where: { publicId: projectId },
      rejectOnEmpty: true,
    });
    await db.sequelize.transaction(async (transaction) => {
      await lockForTransaction({
        sequelize: db.sequelize,
        transaction,
        namespace: 'projectDeletion',
        id: project.id,
      });
      await sweepUpTo(cutoff);
    });

    expect(await get(`/supervisions/${id}`)).toMatchObject(KEPT);
    expect(
      await next.done(next.call('get', `/supervisions/${other}`))
    ).toMatchObject(BY_SWEEP);
    await sweepUpTo(cutoff);
    expect(await get(`/supervisions/${id}`)).toMatchObject(BY_SWEEP);
  });

  test('is erased however little a batch takes', async () => {
    const id = await openShelf('shelf:batches');
    for (const at of [0, 1, 2, 3]) await note({ id, text: `batch-${at}`, at });
    const closed = [
      await world.closed('shelf:batch:1'),
      await world.closed('shelf:batch:2'),
    ];
    const readings = [
      await level('shelf:batch:1', 1),
      await level('shelf:batch:2', 2),
      await level('shelf:batch:2', 3),
    ];
    await sweepUpTo(await moment(), 1);

    expect(await erasedOf(id)).toEqual([true, true, true, false]);
    for (const each of closed) {
      expect(await get(`/supervisions/${each}`)).toMatchObject(BY_SWEEP);
    }
    for (const each of readings) {
      expect(await get(`/observations/${each.id}`)).toMatchObject(BY_SWEEP);
    }
  });
});

describe('an observation past the window', () => {
  const withdraw = (subject: string, withdraws: string) => {
    return world.observe(subject, { name: NAME, value: undefined, withdraws });
  };

  test('is kept while it is the last an open supervision reads', async () => {
    const subject = 'level:read';
    await openShelf(subject);
    const old = await level(subject, 1);
    const last = await level(subject, 2);
    const revised = await level(subject, 3, { revision: 'r1' });
    const between = await moment();
    const next = await level(subject, 4);
    await sweepUpTo(between);

    expect(await get(`/observations/${old.id}`)).toMatchObject({
      subject: null,
      value: null,
      observer: null,
      ...BY_SWEEP,
    });
    for (const each of [last, revised, next]) {
      expect(await get(`/observations/${each.id}`)).toEqual(each);
    }
    await sweepUpTo(await moment());
    expect(await get(`/observations/${last.id}`)).toMatchObject(BY_SWEEP);
    for (const each of [revised, next]) {
      expect(await get(`/observations/${each.id}`)).toEqual(each);
    }
  });

  test.each([
    { observerType: 'user' },
    { observerId: 'another' },
    { observerKind: 'agent' },
    { revision: 'r1' },
  ])('is kept while the later one differs in %o', async (more) => {
    const subject = `level:${Object.keys(more)[0]}`;
    await openShelf(subject);
    const first = await level(subject, 1);
    const later = await level(subject, 2);
    await db.sequelize.transaction(async (transaction) => {
      // What the API records of another credential of the same identity.
      await db.sequelize.query('SET LOCAL session_replication_role = replica', {
        transaction,
      });
      await db.Observation.update(more, {
        where: { publicId: later.id },
        transaction,
      });
    });
    await sweepUpTo(await moment());
    for (const { id } of [first, later]) {
      expect(await get(`/observations/${id}`)).toMatchObject(KEPT);
    }
  });

  test('goes where only another name of its subject is read', async () => {
    const subject = 'level:name';
    await openShelf(subject);
    const read = await level(subject, 1);
    const unread = await level(subject, 1, { name: 'stock.colour' });
    await sweepUpTo(await moment());
    expect(await get(`/observations/${read.id}`)).toEqual(read);
    expect(await get(`/observations/${unread.id}`)).toMatchObject(BY_SWEEP);
  });

  test('holds off no decision while it goes', async () => {
    const id = await openShelf('level:deciding');
    const { stream_id } = await level('level:slow', 1);
    const cutoff = await moment();
    const { sweeping } = await db.sequelize.transaction(async (transaction) => {
      await db.ObservationStream.findOne({
        where: { publicId: stream_id },
        lock: transaction.LOCK.UPDATE,
        transaction,
      });
      const swept = sweepUpTo(cutoff);
      await pollFor({
        read: async () => {
          const [rows] = await db.sequelize.query(
            `SELECT 1 FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock'`
          );
          return rows.length;
        },
        pick: (found) => {
          return found > 0 || undefined;
        },
      });
      expect(await note({ id, text: 'meanwhile', at: 0 })).toMatchObject({
        record: { generation: 1 },
      });
      return { sweeping: swept };
    });
    await sweeping;
    const { data } = await get('/observations', {
      project_id: projectId,
      subject: 'level:slow',
    });
    expect(data).toEqual([]);
  });

  test('goes with its subject once nobody reads it', async () => {
    const subject = 'level:sentinel-unread';
    const id = await openShelf(subject);
    const first = await level(subject, 1);
    await world.done(world.send(id, { type: 'close' }, 0));
    await sweepUpTo(await moment());

    expect(await get(`/observations/${first.id}`)).toMatchObject(BY_SWEEP);
    expect(await tablesWith('sentinel-unread')).toEqual([]);
    const next = await level(subject, 2);
    expect(next.stream_id).not.toBe(first.stream_id);
    expect(next.stream_seq).toBe(1);
  });

  test('is kept where its stream has a later one within the window', async () => {
    const subject = 'level:unread';
    const first = await level(subject, 1);
    const between = await moment();
    const second = await level(subject, 2);
    await sweepUpTo(between);

    expect(await get(`/observations/${first.id}`)).toMatchObject(BY_SWEEP);
    expect(await get(`/observations/${second.id}`)).toEqual(second);
    expect((await level(subject, 3)).stream_id).toBe(second.stream_id);
  });

  test('goes with its withdrawal, and stays with it', async () => {
    const subject = 'level:withdrawn';
    await openShelf(subject);
    const first = await level(subject, 1);
    const gone = await withdraw(subject, first.id);
    await sweepUpTo(await moment());
    for (const each of [first, gone]) {
      expect(await get(`/observations/${each.id}`)).toMatchObject(KEPT);
    }
    await level(subject, 2);
    // The withdrawal is in a later batch than what it withdrew.
    await sweepUpTo(await moment(), 1);
    for (const each of [first, gone]) {
      expect(await get(`/observations/${each.id}`)).toMatchObject(BY_SWEEP);
    }
  });
});
