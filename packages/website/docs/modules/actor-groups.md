---
description: 'Group end users who act together, each an admin or a member, under policies that cap every call made in the group.'
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Actor Groups

An Actor Group holds [actors](./actors.md) of one project who act together, such as the people of one customer or one company, and the policies that cap what each may do there.

## Overview

A group belongs to a project and is identified by a public `id` prefixed with `agrp_`. Its members are the project's actors, each with a role, and an actor may be in any number of groups. A call acts in one group at most: the one its [actor token](./actor-tokens.md#acting-in-a-group) or its [session](./sessions.md) names. The group's policies then cap every check the call makes, as an [organization's policies](./organizations.md#who-holds-what) cap its projects.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

### Actor Group

| Field               | Type     | Description                                                                                            |
| ------------------- | -------- | ------------------------------------------------------------------------------------------------------ |
| `id`                | string   | Public identifier prefixed with `agrp_`                                                                |
| `srn`               | string   | `srn:project/<project>/actor_group/<id>`                                                               |
| `project_id`        | string   | The project whose actors it holds                                                                      |
| `name`              | string   | Display name                                                                                           |
| `policy_ids`        | string[] | The [policies](./policies.md) that [cap its members](#the-groups-cap); may be empty                    |
| `member_policy_ids` | string[] | The [policies](./policies.md) that [grant the `member` role](#a-deployments-own-actions); may be empty |
| `created_at`        | string   | ISO 8601 creation timestamp                                                                            |
| `updated_at`        | string   | ISO 8601 last-updated timestamp                                                                        |

### Member

| Field            | Type   | Description                    |
| ---------------- | ------ | ------------------------------ |
| `actor_group_id` | string | The group                      |
| `actor_id`       | string | The actor                      |
| `role`           | string | `admin` or `member`            |
| `created_at`     | string | When the actor joined          |
| `updated_at`     | string | When its role was last changed |

## Key Concepts

### The group a call acts in

- An [actor token](./actor-tokens.md) created with `actor_group_id` acts in that group on every request.
- A [session](./sessions.md) created with `actor_group_id` acts in it on every turn, for the turn's actor. A session a call in a group opens for an actor, a [formation](./formations.md)'s included, acts in the call's group. A [fork](./sessions.md#forking) of a session in a group acts in it too.
- Work a call starts acts in the call's group: the tool calls of its turns, under `run_as: agent` too, and what an [`On-Behalf-Of`](./tools.md#writing-on-behalf-of-a-tool-call) callback of them does.
- A call that names no group acts in none, and no group's policies cap it.

A token or a session naming a group its actor is not in is `403 ACTOR_GROUP_MEMBERSHIP_REQUIRED`, whether the group exists or not. A request acting in one group that names another is `400 ACTOR_GROUP_MISMATCH`.

### The group's cap

`policy_ids` is a cap: a call in the group's context is allowed only what its own grant allows and these policies allow too. `${iam:ActorId}` is bound to the member. Empty, they narrow nothing. They are read at each check, so a change applies to the next one, and a refusal names the group: `meta.denied_by` is `{ "type": "actor_group", "id": "agrp_…" }`, and its `hint` points at these `policy_ids`.

The caller must hold every grant the policies carry, else `403 POLICY_GRANT_NOT_HELD`. A policy a group names cannot be deleted.

### The group's budget

An [`actor_group` quota](./quotas.md#actor-group-scope) caps the tokens or the cost of every call made in the group, whichever member made it, or the [units](./quotas.md#unit-enforcement) your app reports for it.

In a project with an [actor spend binding](./actor-spend-bindings.md#who-pays), the group's ledger account, `actor_group:<id>`, pays for those calls in place of the member's, and they are refused once it cannot.

### Removing a member

Removing an actor ends the group for it at once. An actor token naming the group is allowed nothing from then on, each refusal a `403 FORBIDDEN` saying the actor is not a member (`Forbidden: actor actor_… is not a member of actor group agrp_…`, `meta.denied_by` `{ "type": "actor_group", "id": "agrp_…", "non_member": "actor_…" }`), a turn of a session in the group is `403 ACTOR_GROUP_MEMBERSHIP_REQUIRED`, and the group's policies stop capping the actor's other calls. Deleting the group does so for every member; the actors stay. A group with a [subscription](./subscriptions.md#deleting-the-subscriber) its gateway will renew is not deleted: `409 SUBSCRIPTION_ACTIVE`. Deleting an actor removes its memberships.

### Roles

A role governs a request that [serves an actor](./actors.md#work-an-actors-turn-starts), on top of the caller's own policies. A project credential serving no actor manages any group its policies allow.

| Request serving an actor       | `admin` | `member` | Not a member |
| ------------------------------ | ------- | -------- | ------------ |
| Read the group and its members | yes     | yes      | `404`        |
| Rename or delete the group     | yes     | no       | `404`        |
| Add, change or remove a member | yes     | no       | `404`        |
| Leave (remove itself)          | yes     | yes      | `404`        |
| Set the group's policies       | no      | no       | no           |

- A `member` making an admin's change is `403 ACTOR_GROUP_ADMIN_REQUIRED`.
- `policy_ids` cap admins too, so sending them, or `member_policy_ids`, is `403 ACTOR_GROUP_POLICIES_FORBIDDEN`.
- An actor that creates a group becomes its `admin`.
- A listing returns the groups the actor is in; an `actor_id` naming another actor is `400 ACTOR_MISMATCH`.

### A deployment's own actions

A deployment that [registers actions](./iam.md#deployment-registered-actions) on `actor_group`, such as buying credits for a group, asks [`POST /api/v1/iam/check`](/docs/api/iam/check-iam-permission) with the person's own [actor token](./actor-tokens.md). The person's role in the group the check names then decides, on top of the token's policies:

| Role         | Allowed                                                    |
| ------------ | ---------------------------------------------------------- |
| `admin`      | every registered action                                    |
| `member`     | what the group's `member_policy_ids` grant; empty, nothing |
| Not a member | nothing                                                    |

- The role is read at each check, in the group named, whichever group the token acts in. A check on every group (`srn:project/<project>/actor_group`) is refused.
- `${iam:ActorId}` in the member policies is bound to the member. They grant no `actor-groups:*` action: changing the group stays the admin's.
- The caller setting `member_policy_ids` must hold every grant they carry, else `403 POLICY_GRANT_NOT_HELD`. A policy they name cannot be deleted.
- A request serving no actor is held to its own policies alone.

## Access Rules

- Each route needs its `actor-groups:*` action on `srn:project/<project>/actor_group/<id>`.
- A member is an actor of the group's project; any other is `400 ACTOR_NOT_FOUND`.
- A [formation](./formations.md) declares a group as `actor_group`, with `name`, `policy_ids` and `member_policy_ids`. Members are added through the API.

## Errors

| Code                              | Status | When                                                 |
| --------------------------------- | ------ | ---------------------------------------------------- |
| `ACTOR_GROUP_MEMBERSHIP_REQUIRED` | `403`  | The call names a group its actor is not a member of  |
| `ACTOR_GROUP_MISMATCH`            | `400`  | The call acts in one group and names another         |
| `ACTOR_GROUP_ADMIN_REQUIRED`      | `403`  | A request serving an actor needs the `admin` role    |
| `ACTOR_GROUP_POLICIES_FORBIDDEN`  | `403`  | A request serving an actor sent the group's policies |
| `ACTOR_NOT_FOUND`                 | `400`  | The member is no actor of the group's project        |
| `SUBSCRIPTION_ACTIVE`             | `409`  | The group deleted has a subscription that will renew |

## Examples

### Create a group and add a member

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-actor-group \
  --project-id proj_V1StGXR8Z5jdHi6B \
  --name Acme \
  --policy-ids '["pol_V1StGXR8Z5jdHi6B"]'

naturali-engine put-actor-group-member \
  --actor-group-id agrp_V1StGXR8Z5jdHi6B \
  --actor-id actor_V1StGXR8Z5jdHi6B \
  --role admin
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data: group } = await naturaliEngine.actorGroups.createActorGroup({
  body: {
    project_id: 'proj_V1StGXR8Z5jdHi6B',
    name: 'Acme',
    policy_ids: ['pol_V1StGXR8Z5jdHi6B'],
  },
});

await naturaliEngine.actorGroups.putActorGroupMember({
  path: {
    actor_group_id: 'agrp_V1StGXR8Z5jdHi6B',
    actor_id: 'actor_V1StGXR8Z5jdHi6B',
  },
  body: { role: 'admin' },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST "$NATURALI_ENGINE_BASE_URL/api/v1/actor-groups" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"project_id":"proj_V1StGXR8Z5jdHi6B","name":"Acme","policy_ids":["pol_V1StGXR8Z5jdHi6B"]}'

curl -X PUT "$NATURALI_ENGINE_BASE_URL/api/v1/actor-groups/agrp_V1StGXR8Z5jdHi6B/members/actor_V1StGXR8Z5jdHi6B" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"role":"admin"}'
```

</TabItem>
</Tabs>

### Open a session in the group

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine create-session \
  --agent-id agent_V1StGXR8Z5jdHi6B \
  --actor-id actor_V1StGXR8Z5jdHi6B \
  --actor-group-id agrp_V1StGXR8Z5jdHi6B
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data: session } = await naturaliEngine.sessions.createSession({
  body: {
    agent_id: 'agent_V1StGXR8Z5jdHi6B',
    actor_id: 'actor_V1StGXR8Z5jdHi6B',
    actor_group_id: 'agrp_V1StGXR8Z5jdHi6B',
  },
});
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST "$NATURALI_ENGINE_BASE_URL/api/v1/sessions" \
  -H "Authorization: Bearer $NATURALI_ENGINE_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"agent_id":"agent_V1StGXR8Z5jdHi6B","actor_id":"actor_V1StGXR8Z5jdHi6B","actor_group_id":"agrp_V1StGXR8Z5jdHi6B"}'
```

</TabItem>
</Tabs>
