# @naturali/control

Supervisory control in closed loop, over a domain that AI operates: a pure core
that decides from observations and records why. No database, no network, no
clock: the host passes the time and the evidence in.

Private to this workspace.

## Expressions

`evaluate({ expression, scope })` reads the JSON Logic syntax with strict
semantics: it answers, or throws an `ExpressionError` with a `reason`. It never
coerces a value.

- An absent value reads as `null`. Comparing `null` is an error; test it with
  `is_null`.
- Order compares two numbers or two times written `YYYY-MM-DDTHH:MM:SS.sssZ`.
- `if`, `and` and `or` stop at the answer and accept only booleans.
- `in` searches a list, never a text.
- `filter`, `map`, `some` and `all` name the current item `item`; the rest of
  the scope stays readable in the body.

The scope holds JSON values: finite numbers, well-formed text, at most 64
levels and one mebibyte of text, which is what `canonicalJson` accepts. The host
checks it before calling: beyond it, `evaluate` promises nothing.

`checkExpression({ expression, roots })` runs at publication. It answers every
problem with its place (undeclared `var` paths, numbers that are not finite, malformed text, unknown operators, wrong
arguments, an iterator inside another) and the most nodes one evaluation can visit.

`conformance/expr.json` holds one vector per rule, as data, for any other
implementation to run.
