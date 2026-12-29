import { db } from 'src/db';
import { uniteActors } from 'src/lib/actorUnion';
import type { Transaction } from 'src/lib/dbTransaction';

import {
  holdingsOf,
  joinActors,
  startUnionProject,
  type UnionProject,
} from '../../fixtures/actorUnions';
import { ledgerClient } from '../../fixtures/ledgers';

/** What a union refuses, and that a refusal writes nothing. */

type Pair = { from: string; into: string };

let project: UnionProject;

beforeAll(async () => {
  process.env.ACTOR_UNION_WORKER_DISABLED = 'true';
  project = await startUnionProject({ prefix: 'unionrefuse' });
});

afterAll(async () => {
  delete process.env.ACTOR_UNION_WORKER_DISABLED;
  await project.close();
});

const pair = async (): Promise<Pair> => {
  return { from: await project.actor(), into: await project.actor() };
};

const actorRow = (publicId: string) => {
  return db.Actor.findOne({ where: { publicId }, rejectOnEmpty: true });
};

const stateOf = async (ids: string[]) => {
  const rows = await db.Actor.findAll({
    where: { publicId: ids },
    order: [['id', 'ASC']],
    raw: true,
  });
  const held = await Promise.all(
    rows.map(({ publicId }) => {
      return holdingsOf(publicId);
    })
  );
  const items = await db.QueueItem.count({ where: { queue: 'actor_unions' } });
  return { rows, held, items };
};

/** Refused in the shape, with nothing written. */
const expectRefused = async (
  args: Pair & { reason: string; shape?: 'chat' | 'accounts' }
) => {
  const { from, into, reason, shape = 'accounts' } = args;
  const before = await stateOf([from, into]);
  expect(await joinActors({ from, into, shape })).toEqual({
    status: 'refused',
    reason,
  });
  expect(await stateOf([from, into])).toEqual(before);
};

const providerOf = async (agentId: string): Promise<string> => {
  const res = await project.api().get(`/api/v1/agents/${agentId}`);
  return res.body.ai_provider_id;
};

/** An address, and a conversation there with a channel where one is asked. */
const createAddress = async (args: {
  actorDbId: number | null;
  projectDbId: number;
}) => {
  const { id } = await db.Address.create({
    projectId: args.projectDbId,
    kind: 'telegram',
    identifier: project.unique('telegram:dm:'),
    actorId: args.actorDbId,
    actorBound: false,
  });
  return id as number;
};

const mintedForGroup = async (args: {
  actorDbId: number;
  projectDbId: number;
}) => {
  const channel = await db.Channel.create({
    projectId: args.projectDbId,
    kind: 'telegram',
    transport: 'webhook',
    routingKey: project.unique('route'),
    action: {},
  });
  await db.ChannelConversation.create({
    channelId: channel.id as number,
    addressId: await createAddress({ ...args, actorDbId: null }),
    agentPublicId: await project.createAgent({}),
    actorId: args.actorDbId,
  });
};

const SIDES = ['from', 'into'] as const;

describe.each(SIDES)('refused for the actor of `%s`', (side) => {
  test('that does not exist', async () => {
    await expectRefused({
      ...(await pair()),
      [side]: 'actor_V1StGXR8Z5jdHi6B',
      reason: 'actor_not_found',
    });
  });

  test('that already leads to another', async () => {
    const joined = await pair();
    await joinActors({ ...joined, shape: 'accounts' });
    await expectRefused({
      ...(await pair()),
      [side]: joined.from,
      reason: 'signpost',
    });
  });

  test.each(['agentId', 'chatId'] as const)(
    'that has an `%s` behind it',
    async (column) => {
      const own = await pair();
      const agentId = await project.createAgent({});
      const chat = await project.created('/api/v1/chats', {
        project_id: project.projectId,
        ai_provider_id: await providerOf(agentId),
      });
      const backing =
        column === 'agentId'
          ? await db.Agent.findOne({ where: { publicId: agentId } })
          : await db.Chat.findOne({ where: { publicId: chat.id } });
      await db.Actor.update(
        { [column]: backing!.id },
        { where: { publicId: own[side] } }
      );
      await expectRefused({ ...own, reason: 'backed_by_agent_or_chat' });
    }
  );

  test('that another actor owns, so ownership stays one level', async () => {
    const own = await pair();
    const owner = await project.actor();
    const res = await project
      .api()
      .patch(`/api/v1/actors/${own[side]}`)
      .send({ owner_actor_id: owner });
    expect(res.status).toBe(200);
    await expectRefused({ ...own, reason: 'owned_actor' });
  });

  test('minted for a conversation of several people', async () => {
    const own = await pair();
    const { id, projectId } = await actorRow(own[side]);
    await mintedForGroup({
      actorDbId: id as number,
      projectDbId: projectId,
    });
    await expectRefused({ ...own, reason: 'shared_conversation' });
  });
});

test('refused for one actor joined into itself', async () => {
  const from = await project.actor();
  await expectRefused({ from, into: from, reason: 'same_actor' });
});

test('refused back into the actor that leads to it', async () => {
  const { from, into } = await pair();
  await joinActors({ from, into, shape: 'accounts' });
  await expectRefused({ from: into, into: from, reason: 'signpost' });
});

test('refused across projects', async () => {
  const other = await project.api().post('/api/v1/projects').send({
    name: 'elsewhere',
  });
  const into = await project.actor({ project_id: other.body.id });
  await expectRefused({
    from: await project.actor(),
    into,
    reason: 'different_projects',
  });
});

test('refused into an actor minted for an address, which it would go with', async () => {
  const own = await pair();
  const { id, projectId } = await actorRow(own.into);
  await createAddress({ actorDbId: id as number, projectDbId: projectId });
  await expectRefused({ ...own, reason: 'minted_for_address' });
});

test('refused while a policy names the actor that goes, and not the one that stays', async () => {
  const own = await pair();
  const naming = (id: string) => {
    return project.createPolicy({
      statement: [
        {
          effect: 'Allow',
          action: ['actors:GetActor'],
          resource: [`srn:project/${project.projectId}/actor/${id}`],
        },
      ],
    });
  };
  await naming(own.into);
  const policyId = await naming(own.from);
  await expectRefused({ ...own, reason: 'named_by_policy' });
  await expectRefused({ ...own, reason: 'named_by_policy', shape: 'chat' });

  await project.api().delete(`/api/v1/policies/${policyId}`);
  expect(await joinActors({ ...own, shape: 'accounts' })).toEqual({
    status: 'joined',
  });
});

describe('credits', () => {
  const ledgers = () => {
    return ledgerClient({
      token: project.adminToken,
      projectId: project.projectId,
    });
  };

  /** The actor's account, holding `amount` where given. */
  const accountOf = async (args: {
    actorId: string;
    amount?: string;
    minBalance?: string | null;
  }) => {
    const { account, createLedger, transfer } = ledgers();
    const key = `actor:${args.actorId}`;
    const { id } = await createLedger();
    await account(id, 'source', { min_balance: null });
    await account(
      id,
      key,
      args.minBalance === undefined ? {} : { min_balance: args.minBalance }
    );
    const move = async (from: string, to: string) => {
      if (!args.amount) return;
      const res = await transfer(id, { from, to, amount: args.amount });
      expect(res.status).toBe(201);
    };
    return {
      fund: () => {
        return move('source', key);
      },
      spend: () => {
        return move(key, 'source');
      },
    };
  };

  test('two accounts are refused while the one that goes holds any', async () => {
    const own = await pair();
    const credits = await accountOf({ actorId: own.from, amount: '5.00' });
    await credits.fund();
    await expectRefused({ ...own, reason: 'credit_balance' });

    await credits.spend();
    expect(await joinActors({ ...own, shape: 'accounts' })).toEqual({
      status: 'joined',
    });
  });

  test('and while it owes, on an account with no floor', async () => {
    const own = await pair();
    const credits = await accountOf({
      actorId: own.from,
      amount: '5.00',
      minBalance: null,
    });
    await credits.spend();
    await expectRefused({ ...own, reason: 'credit_balance' });
  });

  test('those of the one that stays, or of a chat, refuse nothing', async () => {
    const own = await pair();
    await (await accountOf({ actorId: own.into, amount: '5.00' })).fund();
    expect(await joinActors({ ...own, shape: 'accounts' })).toEqual({
      status: 'joined',
    });
    const chat = await pair();
    await (await accountOf({ actorId: chat.from, amount: '5.00' })).fund();
    expect(await joinActors({ ...chat, shape: 'chat' })).toEqual({
      status: 'joined',
    });
  });
});

test('the caller’s transaction fails after it, and nothing is written', async () => {
  const own = await pair();
  await project.memory(own.from);
  const before = await stateOf([own.from, own.into]);

  await expect(
    db.sequelize.transaction(async (transaction: Transaction) => {
      expect(
        await uniteActors({ ...own, shape: 'accounts', transaction })
      ).toEqual({ status: 'joined' });
      throw new Error('the caller’s own write failed');
    })
  ).rejects.toThrow('the caller’s own write failed');

  expect(await stateOf([own.from, own.into])).toEqual(before);
});
