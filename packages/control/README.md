# @naturali/control

Supervisory control in closed loop, over a domain that AI operates: a pure core
that decides from observations and records why. No database, no network, no
clock: the host passes the time and the evidence in.

It runs inside naturali engine, which hosts it, and is not published on its own.

## Expressions

`evaluate({ expression, scope })`, in `src/expr/evaluate.ts`, reads the JSON Logic
syntax with strict semantics. For an expression that `checkExpression` accepts and a scope that
`canonicalJson` accepts, it answers or throws an `ExpressionError` with a
`reason`. It never coerces a value. `validateKind` makes the first check for every expression
of a kind: without the two it refuses only the malformed parts it reaches.

- An absent value reads as `null`. Comparing `null` (`==`, `!=`, an order, or in
  `in`, on either side) is an error; test it with `is_null`.
- The set operators and `distinct_by` compare items by the canonical JSON of the
  item, or of the keys they name, so there two `null` are the same. The keys are a
  list of 1 to 256 names written in the expression: any other form is refused,
  by publication too. An item without a named key is an error.
- Order compares two numbers or two times written `YYYY-MM-DDTHH:MM:SS.sssZ`.
- Whoever parses the JSON rounds an integer over 2^53 before the core reads it, so
  two become one. Write such an id as text.
- `if`, `and` and `or` stop at the answer and accept only booleans.
- `in` searches a list, never a text.
- `filter` names the current item `item`; the rest of the scope stays readable in
  the body. Over the `value` of an `all` input, read by its path, `item` is a
  reading and takes only a reading's paths and those its `value` declares.
- `time_add` takes whole seconds, at most 10^9 either way.

An operator reads lists of at most 256 items, and a set operator compares at
most 2^20 characters, so work and memory follow the static cost.

`canonicalJson(value)` writes RFC 8785, or throws a `CanonicalJsonError` for a
number that is not finite, text with a lone surrogate or U+0000, more than 64 levels or an output of
more than 2^20 characters. A length in characters is in UTF-16 units, but for one in
a schema and that of the `id` of an event, in Unicode code points. The size of a
JSON in bytes is that of its canonical form in UTF-8.

`checkExpression({ expression, roots })`, in `src/expr/check.ts`, runs at publication. It answers the first
problem it finds, with its place, or none and a bound on the nodes one evaluation
can visit, where a set operator or `distinct_by` counts as 4096. It refuses:

- a `var` that is not a literal, declared path of at most 1024 characters, made
  of names (`[A-Za-z_][A-Za-z0-9_-]*`) joined by dots, or that names a whole
  root whose shape is an object;
- a number that is not finite, or a text that is malformed or over 4096
  characters;
- an object that is not exactly one known operator with the right arguments;
- a `filter` inside another;
- more than 32 levels.

`conformance/expr.json` holds the rules of meaning as data, for any other
implementation to run.

## Kinds

A kind is the rule of a supervision, as data: a state machine in the format
`kind/1`. Each state declares its `meaning`, the evidence that ends it (`confirm`, a list of
rows), its deadline (`timeout`) and what every event decides (`on`, or `default`). `events`
has what somebody sends. The core adds two, that no kind declares: `close`, which it decides
itself, and `tick`, the clock, which every state decides.
`src/kind/format.ts` is the whole format, and `src/expr/operators.ts` and
`src/expr/syntax.ts` have every operator. `conformance/kinds` holds five:

| Kind                 | What it decides                                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------------------------- |
| `level`              | A correction when a level reaches a limit, floor or ceiling, and no second one while it is on its way         |
| `four-eyes`          | A change, once enough people other than its author approve it, and whether the meter saw it applied           |
| `change-gate`        | A merge, if the change is no worse than its base; an author may contest, and only a person breaks the glass   |
| `evolution-line`     | An integration, with the checks that earlier changes made due and a debt that must fall every so many changes |
| `quorum-publication` | A publication, once enough independent origins say the same; it goes to review when they stop                 |

`four-eyes` ends its action by what the meter reports in `applied`: `true` is `executed`,
`false` is `not_applied`, and a reading of any other shape confirms nothing. In
`evolution-line` the checks a report made due stay due until the owner, a person, sends
`retire` with their names, between changes or in a review; a review then ends.

`level` takes three limits: it acts at `act_at`, is well again at `back_at`, and asks to
reach `aim_at`. Their order says whether the limit is a ceiling (`back_at` below `act_at`) or a
floor, and two that are equal are refused, for one measure would act and be well at once. A person moves them with
`adjust`. With `keeps_gains`, a level better than `aim_at` moves all three with it, so what was
won is not lost again; a reading that is wrong and too good does the same, and a person undoes
it. After a correction the level must hold for `hold_for`: each relapse seen by the end of that
time counts, and one more than `max_relapses` calls a person. Silence of the meter meanwhile ends
the count.

The `meaning` of a state says what it is to who follows the supervision, for as long as it
lasts. What ends a call to a person is to leave the state:

| Meaning | What it says                                    |
| ------- | ----------------------------------------------- |
| `rests` | Nothing is open: no evidence and nobody is owed |
| `waits` | Evidence or an answer is to come                |
| `calls` | A person is to look at it                       |

A decision has the `meaning` of the state it leads to, and `CLOSED` ends any call. `statuses`
names what a decision answers, to which the core adds `HELD`, `CONTROL_INVALID` and `CLOSED`.
The name of a status means nothing to it.

`validateKind(json)` runs at publication and answers `{ kind, problems }`: the
kind and no problems, or `null` and at most 100 problems, each with its `code`, its
place as a JSON Pointer and a message. Of the format it names only the first mismatch, as
of any schema. A kind has at most 256 KiB, and 16 inputs, so that a record can name
64 streams of each. A handler, a `confirm`, the subjects of the inputs, their
revisions and what `validateConfig` evaluates, counted with the seconds of every
`time_add`, visit at most 2^16 nodes each.

The flow of the machine, what its clock compares with `now` and its constant deadlines are
read once all the rest is accepted. The flow is followed without reading its conditions, so for any config and any
evidence:

- nobody waits forever in a state that waits or calls, nor in one that rests where the clock
  stays for want of evidence. The wait ends by the deadline of the state, or by an event that
  only people send and that reads no input there. Either ends it where it leads to another
  state that does not wait, or whose wait ends. A clock that never stays there ends it only
  in the second case. Going round a circle of waits ends nothing, because each move starts
  the deadline again;
- the clock alone brings no state back to itself, by deadlines and for want of evidence, unless
  every state on the way rests and has its evidence, or a person may leave that state. A
  deadline counts only where no person may leave before it, and it counts even where the clock
  never stays. Going round by what a `confirm` says, or a row whose evidence is needed, is not
  refused. A row of a clock without `needs` counts whatever it reads, so evidence that leads
  out of there belongs in a `confirm`;
- a row with an `action` says `until` when it may be done: an expression that
  gives a time, or `null` for as long as its state lasts;
- an action leads to another state that has a timeout, and none is decided while
  another is open;
- no outcome names the state it is already in, if that has a timeout: to stay does not
  start the deadline again, so a row that stays names no `to`. No `confirm` or `timeout`
  names its own state either, with a timeout or without;
- an open action ends by evidence (`confirm`), or by a person, in a row with
  `settle` of an event whose input requires `outcome`, `done` or `cancelled`.
  Deadlines and people alone always lead to such a row, and in that state nothing the
  event evaluates reads an input.

A state whose `meaning` is `calls` has an event only people send that leads to
another state and reads no input there.

Only an `actor` names `events`. Every role names the `principal_kind` it takes, but for the
`executor`, where nothing would read it.

A row of a `confirm` has no `set`, and cannot read `event`: what the sender says is
no evidence. Nor can it read an input whose `revision` reads the event, which would let
the sender choose it. It can read the memory, where a row may have kept what a sender
said. Who observes for an input with `causation` is no agent. The `subject` of an input
reads only the config, so `watchedReadings({ kind, config })` answers which observations wake
a supervision: each `subject` and `name`, the `observers` that may make them, and `at`, the
place in the kind that asks.

`validateKind` accepts a kind where an agent's events move a supervision between waits, and so
put off for ever the deadline that calls a person. It does not prove that a condition is ever true, nor that a `confirm` reads good
evidence, nor that an expression answers, nor that a clock ever rests: one that
changes the memory each time is due again a second later. Whatever fails each time on a person's
way to a settle leaves the action open: a config value that is absent, the
memory, a write its schema refuses, or an input no value fits. Let the rows of every event
on that way read only what its own input requires.

That is for an exploration to find. `tests/unit/explorer` follows a kind, with a small
model of what it controls, through every order of events until no new state
appears. It finds with a shortest path an action with another open, or without
evidence; a supervision nobody wakes, that wakes itself for ever, or from where there is no way
back; and a decision that fails. It holds for that config and that model, and proves nothing
of a host. It refuses a kind or a model where it knows that it could take one time,
generation or reading for another, or that a rule reads a time. `tests/unit/tests/explorer.test.ts`
holds a shelf kept by `level`, and `four-eyes`, to it, and `tests/unit/tests/kind-*.test.ts` every
other kind of the table and `level` with any limits, each with defects planted in its rules.

`conformance/paths` holds, for `level`, `four-eyes` and `evolution-line`, a path to each decision
that the worlds of its tests reach, but to `stopped`, with the kind and the config it holds
for. A host that repeats each step and finds the same `reason`, `state` and `pending` action
decides as the core does. The model counts seconds: a host may make each last longer, if it
stretches the times of the kind and of the config alike. After a change that is meant,
`UPDATE_PATHS=1 pnpm test` writes them again.

Neither `validateKind` nor an exploration proves that an action is safe to do late: its
writer sees to that. Let the action say the state to reach, and not the change to make,
whenever the target can compare. `level` asks to reach one, and whoever orders for a shelf
counts what is there and what is on its way, so an order still to arrive, or stock that
came back, makes the next one smaller. An action that can only be a change is confirmed by
its cause, never by the state it leaves: anything else may have led there.

A `config` or `input` schema uses these keywords of JSON Schema 2020-12:
`type`, `title`, `description`, `enum`, `const`, `properties`, `required`,
`additionalProperties` (a boolean), `items`, `minItems`, `maxItems`,
`minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum` and
`exclusiveMaximum`. `enum` and `const` hold scalars. A schema holds at most 512
schemas, required names and `enum` values in all, and declares what it requires
when it lets in nothing else. So does the schema of the memory.

A list in the `config` or the memory, one whose `type` has `array`, takes a `maxItems` of at most 256: an
operator refuses to read a longer one, so publication refuses it with `too_large` at that
`maxItems`. What a schema leaves untyped is not bounded.

The schema of the memory bounds every value: each text has a `maxLength`, each list
a `maxItems` and each object `additionalProperties: false`, and the longest canonical
JSON it lets in has at most 256 KiB, at 6 bytes a code point. A value past a bound
fails the decision that brings it, with `memory_invalid`.

`validateConfig({ kind, config })` runs when a supervision is created. It answers the
declared memory the supervision starts with, or the problems. A config has at most 64
KiB, and binds every role of the kind to at least one `{ type, id }`.

In a kind with an `executor`, who observes neither sends events, does nor arranges, and who arranges
(the `provisioner`) neither does nor sends events that another than a person may send.
`validateConfig` refuses one `{ type, id }` with two such roles, and `overlappingRoles({ kind, holders })`
names those of one identity that a host finds behind the holders.

A deadline is a whole number of seconds, from 1 to 10^9. A constant one is
checked with the kind, and one that reads the config, with the config. It reads
nothing else, so it can always be counted. The seconds of a `time_add` that read
at most the config are checked the same way. Those that read a config value that
is absent pass: the rule may test for it first.

What a `var` may read depends on where it is:

| Place                                                                         | Roots                                                      |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `config_invariants`, `memory.initial`, a `timeout`, the `subject` of an input | `config`                                                   |
| The `revision` of an input                                                    | `config`, `memory`, `generation`, `event`                  |
| A row of a `confirm`                                                          | `config`, `memory`, `generation`, `now`, `inputs`          |
| A row of a handler                                                            | `config`, `memory`, `generation`, `now`, `inputs`, `event` |

`event` has `type`, `input` and `principal`, and that has `type`, `id`, `kind`, `identity` and
`acts_for`. `type` and `id` say what sent it, and `identity` who is behind it. Count
people by `identity`: by the whole `principal`, one person with two credentials counts twice.

`memory` has what the kind declares and three keys of the core: `state`, `entered_at` and
`open_action`, the generation of the open action, or 0.

A rule sees only what a reading lists. If a report names the indicators that got worse, one
that it does not measure passes as good: let it name what it measured, and compare that with
what the config requires.

`authorize({ kind, config, type, principal })` answers `allowed` or `forbidden`.
Only a provisioner sends `close`, and nobody sends `tick`.

The `evaluator` of a kind, `control/1`, names the rules that admit it as well as
those that decide, because an audit admits it again. From the first
supervision decided under a version:

- admission may accept more, and never less;
- what a step answers for a kind it admits never changes: the decision, `wake_at`, each
  limit (streams, bytes of an action, items of a list) and each failure;
- a format, `kind/1` or `supervision/1`, keeps its name only while what was written in it
  still reads the same. A new optional field keeps it.

Anything else takes a new version.

`conformance/kind-refusals.json` holds invalid kinds, each as an edit of one of
`level` and `four-eyes` and the problem it has. The two refusals of the whole document,
`too_large` and `not_canonical`, are not there.

A clock compares `now` with a time (`<`, `<=`, `>`, `>=`), outside an iterator:
that time is when to look again, so it reads no `event`, no `generation` and no
`now`. A clock may also keep `now` itself in the memory, and an action may read it in
any way. The host sends it with no input.

## Supervisions

A supervision is a kind with a config, from `openSupervision` on, which throws for what
`validateKind` or `validateConfig` refuses. It commits to its `creator`, and the host asks
first whether they may open it, with `authorize` of a `close`. For each event the host asks
`eventProblems` whether it is a request to this kind and `authorize` whether the
sender may send it, runs `inputQueries` and calls `step`. The `id` of an event has 1 to 256
characters, and its `input` at most 16 KiB.

`inputQueries({ kind, supervision, event })` answers what to look for: the last reading
of each stream that has the `subject`, the `name`, the `revision`, one of the
`observers` and one of the `principal_kind`, up to 65 streams an input: the last recorded, of those whose
reading was observed at `since.observed_at` or later. An input it leaves out has no candidate.

`seen` is the last place of each stream the host watches, read together with the
candidates. It may lack a stream.

`step({ kind, supervision, event, candidates, seen, stop, now, salts })` answers
`{ record, action, supervision }`, the last being the supervision for the next step. It reads no
clock and changes no argument, so a preview is the same call. It decides by the
first of these that answers:

1. a `confirm` of the state that is true. The clock looks for one, and from the deadline
   on any event does, so who comes first changes nothing. One that fails stops here,
   before the deadline; from the deadline on, step 2 decides;
2. the `timeout`, if `now` is at or after it, on any event;
3. `on_missing`, if an input the handler needs is not `ok`. The step reads them all, by
   name and not as the handler lists them, and the first that is `unreadable` fails it;
4. the first row that is true. Under a `stop`, a row with an `action` gives `HELD`
   and changes nothing. The entries of its `action`, and then of its `set`, are
   evaluated in the order of the canonical JSON: the first to fail is the reason.

So a `timeout` hides what only a row would have seen at that event. Where a deadline means
success, let a row of the `confirm` look for the bad reading. It ends an open action like
any other proof, with the `effect` `confirms`.

**Inputs.** The core checks each candidate against the query again, with its `since` and its `causation`,
and against the role, and leaves out of the record what does not answer them. A `close` reads no input, and changes no memory.
A reading stops being `ok` at its deadline: `valid_until`, or its age reaching
`max_age`. The age counts from `observed_at`, however late the reading was
recorded. `max_age` reads the config alone, as the `after` of a `timeout` does.

The candidates go from the last observed to the first; of one `observed_at`, from the last
recorded; of one `recorded_at` too, by `observation_id`, the lowest first, compared as the canonical JSON sorts keys. The record, `chosen`
and the list of `all` keep that order. `latest` takes the first of them, less
those withdrawn, and is `missing` if none is left: `withdrawn_by` is the observation that took it back, later in the same
stream and by the same identity, with any credential of theirs. `all` gives `value` as the list, each with its own status, and
is `ok` if one is, or else has the status of the first. A rule reads the `status` of an input and, of the reading taken
or of each in the list, `status`, `value`, `revision`, `observed_at`, `recorded_at`,
`deadline`, `observation_id` and `observer`. Only a reading that is `ok` has a `value`. One whose time is
after `now` is kept among the candidates of the record and counts from then.

Each input has a `value`, the schema of what it reads, with the keywords of `config`. A
reading whose value it lets not in is `invalid`, so it measures nothing: the input is not
`ok`, and `on_missing` decides. A rule reads only the paths that the schema declares. Of
`all`, the schema is that of each reading.

The `status` of an input is `ok`, `missing`, `expired`, `invalid`, `withdrawn` or `unreadable`. Its
`deadline` is that of the reading taken, over or not, and with `all` the earliest of those that are `ok` or `invalid`. No reading recorded
before the supervision was opened counts. With `last_action` and `last_settle`,
a reading counts if its place in the stream is after what that decision had `seen`, and its
`recorded_at` is that of the decision or later; with a `last_settle`, its `observed_at` too. Where
`seen` lacked the stream, the time decides alone. Four things follow
that a kind has to allow for:

- before the first action, an input `since` the `last_action` is `missing`, so the
  evidence for that action cannot ask for it. Before the first settle, `last_settle`
  counts from the opening;
- the time compared after an action is `recorded_at`, so what was measured before it
  and recorded late counts. An input that confirms asks for the `causation`, or
  compares what only the action could have made;
- with `causation`, the last reading of a stream answers or nothing does: a later one
  without the cause takes the place of one that had it. Whoever measures all the time
  keeps saying the cause, or somebody else confirms;
- a `confirm` is no settle. Without `causation`, a reading that counts from the
  opening or from the `last_settle` still counts after the action it led to is
  confirmed, and may lead to another one, unless the confirming reading takes its
  place. Where the two are different observations, a row keeps in the memory the
  `observation_id` it acted on, and the rule compares it. The explorer refuses a
  kind that reads `observation_id`.

**Failures.** What the data makes impossible is a record with `CONTROL_INVALID`,
its `reason` and the rule, and the memory stays. An input with over 64 streams,
or whose query fails, is `unreadable` and fails only the decision that reads it.
The reasons of the core, which no kind declares, are:

| Reason                | What failed                                                            |
| --------------------- | ---------------------------------------------------------------------- |
| `evaluation_failed`   | An expression, or a query of an input that gives no text               |
| `candidates_exceeded` | An input has over 64 streams: the record keeps its first 65 candidates |
| `action_too_large`    | The canonical JSON of the action has over 16 KiB, or it has none       |
| `memory_invalid`      | That memory breaks its schema                                          |
| `stopped`             | Nothing: a stop holds the action, and the status is `HELD`             |
| `closed`              | Nothing: the event is a `close`, and the status is `CLOSED`            |

`step` throws for what the audit of its record would refuse: a kind of another evaluator
or that is not the one of the supervision, a field too many or too few, an event that `eventProblems`
refuses, a sender with no role, a time in another form or before the last decision, an event after the `close`, a `close` with
an action open, a salt
that is not 16 bytes, two readings of one stream in an input, a reading withdrawn by itself or
before it was made, and a reading, or what withdrew it, past what `seen` says of its stream. Only the audit can tell
a withdrawal of another stream than its reading's, or one `observation_id` on two readings. The two read the same shapes, in `src/supervision/shapes.ts`. It keeps
the digest of each kind object it is given: one loaded anew is digested again, and one
changed in place is not noticed.

**Waking.** `wake_at` is when time alone may change the decision: a second after the
state or the memory changes, or else the first of the deadline of the state, the
deadlines of the inputs still to come, the arrival of a reading of the future, and
the times a clock compares with `now`. It is never under a second away, and `null`
when there is none.

It says the same after a failure, where the times an action compares with `now`
count too: before `wake_at`, only new evidence or an event mends it. The
exceptions are an action that fails and reads `now` in another way, and a `now`
that the memory refuses to keep: nobody knows when time would mend them.

**The record** commits to what somebody wrote or is, and holds the rest in the
clear. Its `decision` tells a host all that follows, without the kind. Only `HELD` and
`CONTROL_INVALID` are known by name, to show what is stuck:

```json
{
  "status": "REVIEW",
  "meaning": "calls",
  "effect": "keeps",
  "reason": "effect_unconfirmed",
  "state_from": "executing",
  "state_to": "review",
  "rule_id": null,
  "action_commitment": null,
  "action_until": null,
  "wake_at": "2026-01-01T10:01:03.000Z"
}
```

`effect` is what became of the open action: it `acts`, `confirms` it by evidence, `settles` it by
a person, or `keeps` things as they were, as evidence does with no action open.
`action_until` is until when the action decided here may be done, and `null` where none is: the `until` of its
row or the deadline of the state it leads to, the earlier of the two. The state still waits to its own deadline for
the effect, and an `until` already past offers the action to nobody. `digest` covers it all, so
erasing a content and its salt leaves the chain whole. The config is never changed: to give a role to
another, close the supervision and open a new one. A step needs it, so only that of a closed
supervision can be erased, and an audit then redoes none of its decisions. Nor can an id be erased, of a supervision,
a stream, an observation or a stop: let none say who somebody is.

## Host obligations

The core cannot see what a host does around it. A host:

- sends the clock to a new supervision at once, and then at each `wake_at`, at each new
  observation that `watchedReadings` names, by one of its `observers`, and when a stop is
  lifted. After an event somebody sent it takes the earlier of the new `wake_at` and the one it
  had;
- finds the last reading of each stream for every query, filtered by the `causation` and
  `since.observed_at` after it takes the last and by all else before, and does not leave out one it has:
  the core cannot tell an absent reading from one not looked for;
- takes the events of one supervision one at a time, with a `now` that never goes back;
- keeps the supervision as `step` answers it, and stores the record, the content and the
  salts in one transaction, each salt made anew at random;
- gives an observation one id and one place in its stream, and never changes it. It commits
  to what it says with `commitObservation`, and to who sent or observed with `commitPrincipal`;
- takes the principal from the credential, never from the request, and never lets a caller write
  `cause`, which is in the clear;
- compares roles by who is behind each
  credential, with `overlappingRoles`;
- does an event once: the same `id` with the same type, the same `input_commitment` and the same
  principal, committed with the salts of the first record, gets the first answer, and any other
  use of the `id` is refused;
- calls a person while the last decision has the `meaning` `calls`, since the one that led to
  that state, until the supervision is closed;
- gives an action to who does it once, by its generation, until its `action_until` and not under a stop;
- decides nothing for a kind whose `evaluator` it does not know, and leaves it due;
- keeps the head of the chain where who writes the records cannot;
- has its meters record a value again only when they measured it again, and otherwise
  nothing; a `valid_until` on each reading keeps the last one from standing;
- has something outside it watch that its clock runs: a host that is down calls nobody.

## Audit

`audit({ header, entries })` redoes the history of a supervision from what the host kept,
one record at a time: it opens the supervision from the `header`, checks what each record
commits to, calls `step` with the same evidence and compares the whole record. It
answers `{ verified, diverged, unverifiable }`. It is asynchronous, since `entries` may be a
stream:

```ts
const { verified, diverged } = await audit({ header, entries });
```

The answer has:

- `diverged` is the first generation that does not hold, and why; the audit ends
  there. Generation 0 is the opening: `record` if its creator and their salt are
  there and one cannot be read,
  `input` if the creator or the config is another than the header commits to, `sender` if the config gives them no role to open it. The others are below.
- `unverifiable` lists the generations an erased content keeps from being redone, 0 where it is
  that of the creator, every one where it is the config, and never the one that diverged.
  The chain covers them, and their record still says a person decided. What is left
  of them must match its commitment, if its salt is left too, and name states,
  events and versions of the supervision. Their decision is what the record says.
- `verified` is true only if every generation was redone.

Of each entry, the first of these that does not hold is why it diverges:

1. `head`: the record before it, or the opening, is not yet the head of the header. After the last entry it is,
   or the generation that is missing diverges;
2. `record`: it has the fields that the core writes, and no other;
3. `sequence`: it is the next generation of this supervision, at or after the time of the last,
   and that was no `close`;
4. `chain`: `prev` is the digest before it, and `digest` its own. Where `prev` holds, a record that has
   no canonical JSON without its `digest` is `record`;
5. `record`: each observation is one its inputs name, or what withdrew one, once each. What the
   next two digest can be read: each content has a canonical JSON, and each salt is one;
6. `input`: the event, the action and the evidence are those committed to. An id or an action is
   `null` just where the record commits to none. A principal is of the `kind` in the clear. A body
   has the id, the place and the `withdraws` that the record gives it. A withdrawal is of the stream and the identity of its reading;
7. `memory`: it is the one committed to;
8. `sender`: the config, if it is there, gives them a role to send it, but for the clock, which needs none;
9. where nothing it needs was erased, the step gives the same: each salt is
   one, used or not, and it does not throw (`record`); it answers the same candidates (`input`), the rest of the inputs and the decision
   (`decision`), the memory (`memory`) and all else (`record`);
10. `record`, where something was: the clear text tells what the kind does. Its
    times are as the core writes them. Its versions are those
    of the supervision. `state_from` is the `state_to` of the record before,
    and `state_to` where its own memory is. Its `status`, `reason`, `rule_id`, `effect` and `state_to` are, together,
    one decision that its event may lead to from that state: by a row, by evidence, by the deadline, by
    `on_missing`, or by the core, which closes, holds an action under a stop and records a failure. Its `meaning` is that of the
    state it leads to. `action_commitment` and `action_until` are `null` but where it `acts`, and then the
    second is no later than the deadline of the state it leads to. Where the row's `until` is `null`, or reads only
    what is in clear, namely the `deadline` and `status` of inputs, `memory.entered_at` and a config not erased, the
    audit works it out and the second is the earlier of the two: where only an erased config tells the deadline of
    the state, the `until` or a number of whole seconds, one at least, after `evaluated_at`. `wake_at` is `null`, as after a `close`, or a second at least after `evaluated_at`.

When the state was entered, which `memory.entered_at` reads, comes from a memory only where it is
the one committed to; with no salt, the records before tell it.

Of a record that is not redone, these points are all that is checked. Whatever else in it is not what the step
would give or take is only unverifiable: another decision the kind allows there, another `wake_at`, other
`inputs`, an event the step would refuse, such as a `close` with an action open, or a content committed to again.

A redone step needs each content, but for the memory, and each salt of what it commits to. It also
needs the config, and the memory before it: that of the opening is known, and another where that step was redone, or where that memory and its
salt were kept. From one that is not known, the audit goes on at the next that is.

It proves that the rule gives these decisions for this evidence, and that nobody changed what
the chain commits to. The rest is the word of the host: that it left out no reading and no
withdrawal, what it says of `seen`, `now`, `cause` and `stop`, when each observation was
recorded, which credential sent what, and that the evidence is true. Each generation is checked
on its own evidence, so one that leaves out a withdrawal an earlier one names is not found. Nor can it tell a history written again from its opening. It throws for a header that is no supervision, or whose kind or config is refused, or that has a config without its salt or a salt without its config.
A history with no record has the digest of its opening as `head`.

An export is JSON Lines: the header, then one entry a record (`AuditHeader` and
`AuditEntry`). The header always has the `config_commitment` of the opening, and either both `config` and
`config_salt` or neither. Besides, only what is in `content` and `salts`, and the `body`, the `observer` and the salts
of an observation, may be absent: that was erased, and `null` is a content. An observation may be absent whole. The rest is as in
the files below: a principal that sends has `type`, `id`, `kind`, `identity` and `acts_for`, and one that
observes all but the last. A salt is 32
hexadecimal digits in lower case. The audit reads what a
line means and not how it is written: of a key written twice, only the last counts.
`conformance/supervisions` holds some, which show together each way that a decision
goes. More may be added; from the first supervision decided, none is written again.

`conformance/audits.json` holds what an audit answers when somebody changed or erased a part of
one of them. A case keeps its first `generations`, or all, and changes the list of its lines, the
header first, at the JSON Pointers of `set` and `remove`. Its `verdict` is `null` where the audit
throws for the header.

```
pnpm --filter @naturali/control build
node packages/control/dist/audit.mjs supervision.jsonl
```

exits with 0 if verified, 1 on a divergence, 2 if the file is no export or this
version refuses its kind or config, and 3 if the chain holds but something was erased.

## Digests

`digest(value)` is `sha256:` and the SHA-256 of the canonical JSON, in hexadecimal, for what
names nobody. `commit({ value, salt })` is `sha256s:` and the same with 16 random bytes
first, for what a person wrote or is: without the salt, a value with few possibilities is
found by trying each.
The first record of a supervision follows the `digest` of its opening, an object with
`supervision_id`, `kind_digest`, `evaluator`, `config_commitment`, `creator` (`kind` and
`commitment`) and `created_at`. The `digest` of a record is that of the record without the key
`digest`. The body of an observation is all that it says, `withdraws` included, so a withdrawal cannot
stand for a reading, and a principal is committed without its `kind`, which stays in the clear. The `causation` of a reading that confirms an action is
`supervision:<supervision_id>:<generation>`. An id is opaque.

## Boundary

The source in `src` imports `ajv`, `createHash` of `node:crypto`, and itself. Only `cli` reads files. A host imports
`@naturali/control` and no file inside it. `tests/harness/controlBoundary.test.mjs`
holds both, the exact version of `ajv`, and the authorship credit in `NOTICE`.
