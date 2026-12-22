# @naturali/control

Supervisory control in closed loop, over a domain that AI operates: a pure core
that decides from observations and records why. No database, no network, no
clock: the host passes the time and the evidence in.

Private to this workspace.

## Expressions

`evaluate({ expression, scope })` reads the JSON Logic syntax with strict
semantics. For an expression that `checkExpression` accepts and a scope that
`canonicalJson` accepts, it answers or throws an `ExpressionError` with a
`reason`. It never coerces a value. The host makes both checks before calling:
without them it refuses only the malformed parts it reaches.

- An absent value reads as `null`. Comparing `null` (`==`, `!=`, an order, the
  first argument of `in`) is an error; test it with `is_null`.
- The set operators and `distinct_by` compare items by the canonical JSON of the
  item, or of the keys they name, so there two `null` are the same. An item
  without a named key is an error.
- Order compares two numbers or two times written `YYYY-MM-DDTHH:MM:SS.sssZ`.
- `if`, `and` and `or` stop at the answer and accept only booleans.
- `in` searches a list, never a text.
- `filter`, `map`, `some` and `all` name the current item `item`; the rest of
  the scope stays readable in the body.

An operator reads lists of at most 256 items, and a set operator compares at
most 2^20 characters, so work and memory follow the static cost.

`canonicalJson(value)` writes RFC 8785, or throws a `CanonicalJsonError` for a
number that is not finite, malformed text, more than 64 levels or an output of
more than 2^20 characters.

`checkExpression({ expression, roots })` runs at publication. It answers the
problems it finds, each with its place, and a bound on the nodes one evaluation
can visit, where a set operator or `distinct_by` counts as 4096. It does not look inside a part it refuses. It refuses:

- a `var` that is not a literal, declared path of at most 1024 characters, made
  of names (`[A-Za-z_][A-Za-z0-9_-]*`) joined by dots, or that names a whole
  root whose shape is an object;
- a number that is not finite, or a text that is malformed or over 4096
  characters;
- an object that is not exactly one known operator with the right arguments;
- an iterator inside another;
- more than 32 levels.

`conformance/expr.json` holds the rules of meaning as data, for any other
implementation to run.

## Kinds

A kind is the rule of a line, as data: a state machine in the format `kind/1`.
Each state declares how evidence leaves it (`confirm`), its deadline
(`timeout`) and what every event decides (`on`, or `default`).
`conformance/kinds` holds two: `restock` and `four-eyes`.

`validateKind(json)` runs at publication and answers `{ kind, problems }`: the
kind and no problems, or `null` and each problem with its `code`, its place as a
JSON Pointer and a message. Outside the format it stops at the first mismatch.
The flow of the machine and its constant deadlines are read once all the rest is
accepted. The flow is followed without reading its conditions, so for any config and any
evidence:

- the clock cannot answer `WAIT` forever. A state where it may stay waiting has a
  timeout, or an event that only people send, that needs no input and that leads
  to another state. States that waits link in a circle have such an event in at
  least one of them, because each move starts the deadline again;
- an action leads to another state that has a timeout, and none is decided while
  another is open;
- an open action ends by evidence (`confirm`), or by a person, in a row with
  `settle` of an event whose input requires `outcome`, `done` or `cancelled`.
  Deadlines and people alone always lead to such a row, and its handler needs no
  input.

A `confirm` cannot read `event`: what the sender says is no evidence. It can read
the memory, where a row may have kept what a sender said, and an input whose query
read the event.

It does not prove that a condition is ever true, nor that a `confirm` reads good
evidence. It knows a wait by the status `WAIT`, and by no other.

A `config` or `input` schema uses these keywords of JSON Schema 2020-12:
`type`, `title`, `description`, `enum`, `const`, `properties`, `required`,
`additionalProperties` (a boolean), `items`, `minItems`, `maxItems`,
`minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum` and
`exclusiveMaximum`. `enum` and `const` hold scalars, and a schema holds at
most 512, with itself. So does the schema of the memory.

`validateConfig({ kind, config })` runs when a line is created. It answers the
declared memory the line starts with, or the problems, where a schema names its
first mismatch only. A config has at most 64
KiB, and binds every role of the kind to at least one `{ type, id }`.

A deadline is a whole number of seconds, from 1 to 10^9. A constant one is
checked with the kind, and one that reads only the config, with the config. One
that reads the memory is not checked here.

`authorize({ kind, config, type, principal })` answers `allowed` or `forbidden`.
Only a provisioner sends `close`, and nobody sends a clock. The host takes
`principal` from the credential, never from the request.

`conformance/kind-refusals.json` holds invalid kinds, each as an edit of one of
the two kinds and the problem it has. The two refusals of the whole document,
`too_large` and `not_canonical`, are not there.

## Digests

`digest(value)` is the SHA-256 of the canonical JSON, for what names nobody.
`commit({ value, salt })` puts 16 random bytes first, for what a person wrote or
is: without the salt, a value with few possibilities is found by trying each.
`requestDigest` commits a request, and `genesis` is what the first record of a
line follows.

## Boundary

The source imports `ajv`, `createHash` of `node:crypto`, and itself. A host imports
`@naturali/control` and no file inside it. `tests/harness/controlBoundary.test.mjs`
holds both, the exact version of `ajv`, and the authorship credit in `NOTICE`.
