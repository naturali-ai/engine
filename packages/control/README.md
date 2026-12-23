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
can visit. It does not look inside a part it refuses. It refuses:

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
