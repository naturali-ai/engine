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
without them it still refuses an unknown operator, wrong arguments and a bad
literal, with the same code as the check, and promises nothing else.

- An absent value reads as `null`. Comparing `null` (`==`, `!=`, an order, the
  first argument of `in`) is an error; test it with `is_null`.
- The set operators and `distinct_by` compare items by their canonical JSON, so
  there two `null` are the same.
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

`checkExpression({ expression, roots })` runs at publication. It answers every
problem with its place, and the most nodes one evaluation can visit. It refuses:

- a `var` that is not a literal, declared path of at most 1024 characters, made
  of names (`[A-Za-z_][A-Za-z0-9_-]*`) joined by dots, or that names a whole
  root with declared members;
- a number that is not finite, or a text that is malformed or over 4096
  characters;
- an unknown operator, or one with the wrong arguments;
- an iterator inside another;
- more than 32 levels.

`conformance/expr.json` holds the rules of meaning as data, for any other
implementation to run.
