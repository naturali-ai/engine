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
without them, `evaluate` promises nothing.

- An absent value reads as `null`. Comparing `null` is an error; test it with
  `is_null`.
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
problem with its place (undeclared `var` paths, numbers that are not finite,
malformed text, unknown operators, wrong arguments, an iterator inside another)
and the most nodes one evaluation can visit.

`conformance/expr.json` holds one vector per rule, as data, for any other
implementation to run.
