---
description: 'Actor auth signs a person in as an actor by a six-digit code emailed to them, delivered through the deployment URL you run.'
---

import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

# Actor Auth

Actor auth signs a person in as an [actor](./actors.md) by a code emailed to them.

## Overview

[`POST /api/v1/actor-auth/code`](/docs/api/actor-auth/send-actor-sign-in-code) issues a six-digit code for an address and `POST`s it, signed, to the deployment's delivery URL, which sends the email. [`POST /api/v1/actor-auth/code/verify`](/docs/api/actor-auth/verify-actor-sign-in-code) spends the code and returns an [actor token](./actor-tokens.md) for the actor whose identity is `email:<address>`, creating it when none holds it. An application's backend calls both with its project credential.

> See the [Permissions Reference](../permissions.md) for the IAM action strings for this module.

## Data Model

A sign-in code is never returned; the server keeps its SHA-256 hash.

| Field        | Type    | Description                                                 |
| ------------ | ------- | ----------------------------------------------------------- |
| `email`      | string  | The address, trimmed and lowercased; at most 320 characters |
| `code`       | string  | Six digits, valid for 10 minutes                            |
| `attempts`   | integer | Wrong codes tried; the fifth spends the code                |
| `expires_at` | string  | When the code expires                                       |

Verify returns the [actor token](./actor-tokens.md#data-model) fields, with its first `access_token` and `refresh_token`, and:

| Field     | Type    | Description                            |
| --------- | ------- | -------------------------------------- |
| `created` | boolean | Whether this sign-in created the actor |

## Key Concepts

### Delivery

The server `POST`s `{ "email", "code", "project_id", "expires_at" }` to `NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_URL`, signed with `NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_SECRET` in the signature header formation handlers verify (`X-Naturali-Engine-Signature` by default, `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`). The receiver sends the email. Any `2xx` is delivered; there is no retry.

- Send answers `204` whether or not the receiver accepted it. A failed delivery is recorded on the request as `ACTOR_SIGN_IN_CODE_DELIVERY_FAILED` and logged, without the code.
- With no delivery URL set, send is `503 ACTOR_SIGN_IN_CODE_DELIVERY_NOT_CONFIGURED`.
- A new code replaces the address's previous one.
- The code appears in no response, log, event, webhook or audit entry.

### Limits

| Limit                         | Refusal                                                   |
| ----------------------------- | --------------------------------------------------------- |
| One code a minute per address | `429 ACTOR_SIGN_IN_CODE_ADDRESS_LIMIT`                    |
| Ten codes a day per address   | `429 ACTOR_SIGN_IN_CODE_ADDRESS_LIMIT`                    |
| Codes a day per project       | `429 ACTOR_SIGN_IN_CODE_PROJECT_LIMIT`, with `meta.limit` |

The project limit is `NATURALI_ENGINE_ACTOR_SIGN_IN_CODES_PER_PROJECT_PER_DAY`. A malformed address is `400 VALIDATION_FAILED` (`meta.field: email`).

### Verifying a code

| Code                             | Answer                                  |
| -------------------------------- | --------------------------------------- |
| Matches a live code              | `201`, the code spent                   |
| None, spent or another project's | `401 INVALID_TOKEN`                     |
| Expired                          | `401 EXPIRED_TOKEN`                     |
| The fifth wrong code             | `429 TOO_MANY_ATTEMPTS`, the code spent |

The actor is the one holding the [identity](./actors.md) `email:<address>`, whichever actor it was linked to; else a new actor with it as its `external_id` and `name`. The token is minted as by [`POST /api/v1/actor-tokens`](/docs/api/actor-tokens/create-actor-token): `audience` and `policy_ids` follow [the token grant](./actor-tokens.md#the-token-grant). A refusal of the token leaves the code unspent.

### Who may call

Both routes are authorized on the project (`srn:project/<project_id>/actor_sign_in_code`): send needs `actor-auth:SendActorSignInCode`; verify needs `actor-auth:VerifyActorSignInCode`, `actors:CreateActor` and `actors:CreateActorToken`. A refused verify leaves the code unspent.

## Configuration

| Environment Variable                                      | Required     | Description                                                                       |
| --------------------------------------------------------- | ------------ | --------------------------------------------------------------------------------- |
| `NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_URL`         | No           | The `http(s)` URL codes are `POST`ed to. Unset, send is `503`.                    |
| `NATURALI_ENGINE_ACTOR_SIGN_IN_CODE_DELIVERY_SECRET`      | With the URL | The secret deliveries are signed with. A URL without it stops the server at boot. |
| `NATURALI_ENGINE_ACTOR_SIGN_IN_CODES_PER_PROJECT_PER_DAY` | No           | Codes one project may ask for in 24 hours (default `1000`); a positive integer.   |

## Examples

### Send a code

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine send-actor-sign-in-code --email ada@example.com
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
import { NaturaliEngineClient } from '@naturali/engine-sdk';
const naturaliEngine = new NaturaliEngineClient({
  baseUrl: 'https://api.example.com',
  token: 'sk_...',
});

const { error } = await naturaliEngine.actorAuth.sendActorSignInCode({
  body: { email: 'ada@example.com' },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/actor-auth/code \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{ "email": "ada@example.com" }'
```

</TabItem>
</Tabs>

### Verify a code

<Tabs groupId="client">
<TabItem value="cli" label="CLI" default>

```bash
naturali-engine verify-actor-sign-in-code \
  --email ada@example.com \
  --code 042917 \
  --audience https://app.example.com \
  --policy-ids '["pol_ABC"]'
```

</TabItem>
<TabItem value="sdk" label="SDK">

```ts
const { data, error } = await naturaliEngine.actorAuth.verifyActorSignInCode({
  body: {
    email: 'ada@example.com',
    code: '042917',
    audience: 'https://app.example.com',
    policy_ids: ['pol_ABC'],
  },
});
if (error) throw new Error(JSON.stringify(error));
```

</TabItem>
<TabItem value="curl" label="curl">

```bash
curl -X POST https://api.example.com/api/v1/actor-auth/code/verify \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{ "email": "ada@example.com", "code": "042917", "audience": "https://app.example.com", "policy_ids": ["pol_ABC"] }'
```

</TabItem>
</Tabs>
