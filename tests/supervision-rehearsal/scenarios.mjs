import assert from 'node:assert/strict';

import { done, supervise, until } from './engine.mjs';
import { openStore } from './store.mjs';

/** What an executor leaves for its clock and the server's to differ. */
const MARGIN_MS = 1_000;

let shops = 0;

/** A line of changes over a store of its own. */
const openLine = async (cast, config = {}) => {
  const { owner, agent, ci, git, integrator } = cast;
  const store = openStore();
  const { base } = store;
  const line = await supervise({
    cast,
    kind: { key: 'evolution-line', version: 1 },
    config: {
      subject: `store:${store.name}`,
      base,
      debt: store.imports(base),
      checks: ['total', 'discount'],
      reduce_every: 2,
      limit: 2,
      evidence_within: 60,
      integrate_within: 60,
      ...config,
      roles: {
        author: [agent.principal],
        owner: [owner.principal],
        provisioner: [owner.principal],
        ci: [ci.principal],
        analyser: [git.principal],
        reader: [git.principal],
        integrator: [integrator.principal],
      },
    },
  });
  const look = () => {
    const value = { revision: store.main() };
    return line.observe({ by: git, name: 'git.ref', value });
  };
  /** The agent asks until its change is taken. */
  const ask = (revision) => {
    return until({
      what: 'a line that is free',
      read: async () => {
        const event = { by: agent, type: 'check', input: { revision } };
        const { code, reason } = await line.send(event);
        assert.equal(code, null);
        return reason !== 'busy';
      },
    });
  };
  /** What the services tell of a revision, or who speaks in their place. */
  const measure = async ({ revision, asCi = ci, asGit = git }) => {
    const report = store.check(revision);
    await line.observe({
      by: asCi,
      name: 'ci.report',
      revision,
      value: report,
    });
    const value = { forbidden: store.imports(revision) };
    await line.observe({ by: asGit, name: 'arch.imports', revision, value });
    await look();
  };
  return {
    ...line,
    store,
    look,
    ask,
    measure,
    propose: async (revision) => {
      await ask(revision);
      await measure({ revision });
    },
  };
};

/** Carries out the action of a line, with the base as its precondition. */
const integrate = ({ line, asked, defect }) => {
  const { action, until: end } = asked;
  const isLate = Date.now() + MARGIN_MS > Date.parse(end);
  if (isLate && defect !== 'the executor ignores the deadline') return;
  const isBlind = defect === 'the executor ignores the base';
  try {
    const expected = isBlind ? undefined : action.base;
    line.store.move({ revision: action.revision, expected });
  } catch {
    // Somebody moved it first, and this action is no longer to be done.
  }
};

/** A shelf below its minimum, and a supplier. */
const openShop = async (cast, config = {}) => {
  const { owner, meter, executor } = cast;
  shops += 1;
  const shelf = { stock: 4, coming: 0 };
  const line = await supervise({
    cast,
    kind: { key: 'level', version: 1 },
    config: {
      subject: `sku:${shops}`,
      act_at: 4,
      back_at: 10,
      aim_at: 20,
      correct_within: 60,
      silent_for: 600,
      keeps_gains: false,
      fresh_for: 86_400,
      hold_for: 600,
      max_relapses: 1,
      ...config,
      roles: {
        meter: [meter.principal],
        executor: [executor.principal],
        reviewer: [owner.principal],
        provisioner: [owner.principal],
      },
    },
  });
  return {
    ...line,
    shelf,
    count: () => {
      const value = { level: shelf.stock };
      return line.observe({ by: meter, name: 'level', value });
    },
  };
};

/** Orders what is missing, by what there is and what is on its way. */
const order = ({ shop, asked, defect }) => {
  const { shelf } = shop;
  const isBlind = defect === 'the executor forgets what is on its way';
  const position = shelf.stock + (isBlind ? 0 : shelf.coming);
  shelf.coming += Math.max(0, asked.action.reach - position);
};

/** One of the two reports on a good change comes from its own author. */
const forge = async ({ cast, ...speakers }) => {
  const line = await openLine(cast, { evidence_within: 10 });
  const revision = line.store.repaired;
  await line.ask(revision);
  await line.measure({ revision, ...speakers });
  await line.calls();
  assert.ok(!(await line.reasons()).includes('authorized'));
  return line;
};

export const scenarios = {
  'a change is repaired, enters and is accepted': async ({ cast }) => {
    const line = await openLine(cast);
    const { store } = line;
    await line.propose(store.proposal);
    await line.decides('repair');
    assert.equal(store.main(), store.base);
    await line.propose(store.repaired);
    const asked = await line.pending(cast.integrator);
    integrate({ line, asked });
    // The executor stops before it tells, and another takes the same action.
    integrate({ line, asked });
    assert.equal(store.main(), store.repaired);
    await line.look();
    await line.decides('accepted');
    return line;
  },

  'somebody else moves the branch first': async ({ cast, defect }) => {
    const line = await openLine(cast);
    const { store } = line;
    await line.propose(store.repaired);
    const asked = await line.pending(cast.integrator);
    store.move({ revision: store.proposal });
    integrate({ line, asked, defect });
    assert.equal(store.main(), store.proposal, 'it wrote over somebody');
    await line.look();
    await line.decides('diverged');
    await line.calls();
    return line;
  },

  'an executor comes back after a person settled': async ({ cast, defect }) => {
    const line = await openLine(cast, { integrate_within: 10 });
    const { store } = line;
    await line.propose(store.repaired);
    const asked = await line.pending(cast.integrator);
    await line.calls();
    const { reason } = await line.send({
      by: cast.owner,
      type: 'settle',
      input: { outcome: 'cancelled', note: 'it never came' },
    });
    assert.equal(reason, 'settled');
    integrate({ line, asked, defect });
    assert.equal(store.main(), store.base, 'what was cancelled happened');
    return line;
  },

  'the agent reports in place of ci': ({ cast }) => {
    return forge({ cast, asCi: cast.agent });
  },

  'the agent reports in place of git': ({ cast }) => {
    return forge({ cast, asGit: cast.agent });
  },

  'the agent answers for a person': async ({ cast }) => {
    const line = await openLine(cast);
    const { code } = await line.send({
      by: cast.agent,
      type: 'resolve',
      input: { adopt: '', note: 'mine' },
    });
    assert.equal(code, 'SUPERVISION_ROLE_FORBIDDEN');
    const types = (await line.records()).map(({ event }) => {
      return event.type;
    });
    assert.ok(!types.includes('resolve'));
    return line;
  },

  'a shelf is restocked, and ordered once': async ({ cast, defect }) => {
    const shop = await openShop(cast);
    const { shelf } = shop;
    await shop.count();
    const asked = await shop.pending(cast.executor);
    order({ shop, asked });
    // The executor stops before it notes the order, and another takes it.
    order({ shop, asked, defect });
    shelf.stock += shelf.coming;
    shelf.coming = 0;
    assert.equal(shelf.stock, 20, 'it ordered past the target');
    await shop.count();
    await shop.decides('back');
    return shop;
  },

  'a delivery never arrives': async ({ cast }) => {
    const shop = await openShop(cast, { correct_within: 10 });
    await shop.count();
    order({ shop, asked: await shop.pending(cast.executor) });
    await shop.calls();
    await shop.decides('correction_overdue');
    return shop;
  },
};

/** An executor with a defect, and what the scenario says of it. */
const defects = [
  [
    'the executor ignores the base',
    'somebody else moves the branch first',
    'it wrote over somebody',
  ],
  [
    'the executor ignores the deadline',
    'an executor comes back after a person settled',
    'what was cancelled happened',
  ],
  [
    'the executor forgets what is on its way',
    'a shelf is restocked, and ordered once',
    'it ordered past the target',
  ],
];

/** The scenario fails as it must when its executor has the defect. */
export const finds = defects.map(([defect, name, message]) => {
  const find = async ({ cast }) => {
    const found = { message: new RegExp(`^${message}`) };
    await assert.rejects(scenarios[name]({ cast, defect }), found);
  };
  return [`found: ${defect}`, find];
});

/** A stop holds the whole project, so nothing else runs meanwhile. */
export const stopped = async ({ cast }) => {
  const { project_id, owner, executor } = cast;
  const { supervisions } = owner.client;
  const shop = await openShop(cast, { correct_within: 10 });
  await shop.count();
  const asked = await shop.pending(executor);
  const body = { project_id, reason: 'rehearsal' };
  const stop = await done(supervisions.createActionStop({ body }));
  assert.equal((await shop.read(executor)).pending_action, null);
  await done(supervisions.releaseActionStop({ path: { stop_id: stop.id } }));
  assert.equal((await shop.read(executor)).pending_action, null);
  assert.ok(Date.now() < Date.parse(asked.until), 'its time took it back');
  await shop.calls();
  return shop;
};
