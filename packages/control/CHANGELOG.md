# Change Log

All notable changes to this project will be documented in this file.
See [Conventional Commits](https://conventionalcommits.org) for commit guidelines.

## [0.243.2](https://github.com/naturali-ai/engine/compare/v0.243.1...v0.243.2) (2027-01-02)

**Note:** Version bump only for package @naturali/control

## [0.243.1](https://github.com/naturali-ai/engine/compare/v0.243.0...v0.243.1) (2027-01-02)

**Note:** Version bump only for package @naturali/control

## [0.243.0](https://github.com/naturali-ai/engine/compare/v0.242.0...v0.243.0) (2027-01-02)

**Note:** Version bump only for package @naturali/control

## [0.242.0](https://github.com/naturali-ai/engine/compare/v0.241.0...v0.242.0) (2027-01-01)

**Note:** Version bump only for package @naturali/control

## [0.241.0](https://github.com/naturali-ai/engine/compare/v0.240.1...v0.241.0) (2026-12-31)

### Bug Fixes

* **control:** a config list takes a maxItems an operator reads ([#3129](https://github.com/naturali-ai/engine/issues/3129)) ([5f963fc](https://github.com/naturali-ai/engine/commit/5f963fc7e9eba462832195c3380ee875de45eccc))

## [0.240.1](https://github.com/naturali-ai/engine/compare/v0.240.0...v0.240.1) (2026-12-31)

**Note:** Version bump only for package @naturali/control

## [0.240.0](https://github.com/naturali-ai/engine/compare/v0.239.1...v0.240.0) (2026-12-31)

### Bug Fixes

* **control:** an audit takes no memory that nothing commits to ([#3121](https://github.com/naturali-ai/engine/issues/3121)) ([4593413](https://github.com/naturali-ai/engine/commit/4593413d21aea18917946766949b5d266b0049bd))
* **control:** refuse a key list longer than an operator reads ([#3119](https://github.com/naturali-ai/engine/issues/3119)) ([7f05aaf](https://github.com/naturali-ai/engine/commit/7f05aaf2c123faf8daba40299efec76e5fcbbd28))

## [0.239.1](https://github.com/naturali-ai/engine/compare/v0.239.0...v0.239.1) (2026-12-31)

**Note:** Version bump only for package @naturali/control

## [0.239.0](https://github.com/naturali-ai/engine/compare/v0.238.0...v0.239.0) (2026-12-31)

**Note:** Version bump only for package @naturali/control

## [0.238.0](https://github.com/naturali-ai/engine/compare/v0.237.0...v0.238.0) (2026-12-31)

### Bug Fixes

* **control:** an iterator's item over an all input takes only declared paths ([#3105](https://github.com/naturali-ai/engine/issues/3105)) ([cf53393](https://github.com/naturali-ai/engine/commit/cf53393290c42d80a4dc43ad3e64c79e27c3c394))
* **control:** refuse a memory list longer than an operator reads ([#3110](https://github.com/naturali-ai/engine/issues/3110)) ([d055add](https://github.com/naturali-ai/engine/commit/d055add0086881ee50d8042c8372468ea9c0e760))

## [0.237.0](https://github.com/naturali-ai/engine/compare/v0.236.0...v0.237.0) (2026-12-31)

**Note:** Version bump only for package @naturali/control

## [0.236.0](https://github.com/naturali-ai/engine/compare/v0.235.0...v0.236.0) (2026-12-31)

**Note:** Version bump only for package @naturali/control

## [0.235.0](https://github.com/naturali-ai/engine/compare/v0.234.0...v0.235.0) (2026-12-30)

**Note:** Version bump only for package @naturali/control

## [0.234.0](https://github.com/naturali-ai/engine/compare/v0.233.0...v0.234.0) (2026-12-30)

### ⚠ BREAKING CHANGES

* **control:** `distinct_by` takes its key as a list.

### Features

* **control:** compare-by-keys operators take a list of keys, checked at publication ([#3087](https://github.com/naturali-ai/engine/issues/3087)) ([daee3e9](https://github.com/naturali-ai/engine/commit/daee3e97894c9143d74be6fa698addf60666944e))

## [0.233.0](https://github.com/naturali-ai/engine/compare/v0.232.0...v0.233.0) (2026-12-30)

### ⚠ BREAKING CHANGES

* **control:** a row with an `action` requires `until`, an expression that
  gives a time or `null`. `action_until` is the earlier of it and the deadline
  of the state. A stored kind or formation template without `until` is refused:
  publish it again with it.

  * fix(control): audit an until only where all it reads is in clear

  * fix(control): an iterator's variable is nothing an audit lacks

  * refactor(control): name the one variable an iterator binds

  ---------
* **control:** an input of a kind requires `value`, a schema. A reading
  that does not match it is `invalid`: it has no value and `on_missing` decides.
  A rule reads under `inputs.<name>.value` only the paths the schema declares. A
  stored kind or formation template without `value` is refused: publish it again
  with it.

  * fix(control): admit no value a rule cannot take, and wake when an invalid reading expires

  * fix(control): wake when an invalid reading of a list expires

  * test(control): pin the wake of an expired list that holds an invalid reading

  ---------

### Features

* **control:** a row that acts says until when its action is good ([#3079](https://github.com/naturali-ai/engine/issues/3079)) ([25b7f6c](https://github.com/naturali-ai/engine/commit/25b7f6ccc45efa9b4ac04f6cac6e402faeb6b26c))
* **control:** every input of a kind declares the schema of the value it reads ([#3077](https://github.com/naturali-ai/engine/issues/3077)) ([ce25927](https://github.com/naturali-ai/engine/commit/ce25927adacbff105935aff6738482250df516ab))

## [0.232.0](https://github.com/naturali-ai/engine/compare/v0.231.2...v0.232.0) (2026-12-30)

**Note:** Version bump only for package @naturali/control

## [0.231.2](https://github.com/naturali-ai/engine/compare/v0.231.1...v0.231.2) (2026-12-30)

**Note:** Version bump only for package @naturali/control

## [0.231.1](https://github.com/naturali-ai/engine/compare/v0.231.0...v0.231.1) (2026-12-30)

**Note:** Version bump only for package @naturali/control

## [0.231.0](https://github.com/naturali-ai/engine/compare/v0.230.1...v0.231.0) (2026-12-30)

**Note:** Version bump only for package @naturali/control

## [0.230.1](https://github.com/naturali-ai/engine/compare/v0.230.0...v0.230.1) (2026-12-30)

**Note:** Version bump only for package @naturali/control

## [0.230.0](https://github.com/naturali-ai/engine/compare/v0.229.1...v0.230.0) (2026-12-30)

**Note:** Version bump only for package @naturali/control

## [0.229.1](https://github.com/naturali-ai/engine/compare/v0.229.0...v0.229.1) (2026-12-29)

**Note:** Version bump only for package @naturali/control

## [0.229.0](https://github.com/naturali-ai/engine/compare/v0.228.0...v0.229.0) (2026-12-29)

**Note:** Version bump only for package @naturali/control

## [0.228.0](https://github.com/naturali-ai/engine/compare/v0.227.0...v0.228.0) (2026-12-29)

**Note:** Version bump only for package @naturali/control

## [0.227.0](https://github.com/naturali-ai/engine/compare/v0.226.0...v0.227.0) (2026-12-29)

**Note:** Version bump only for package @naturali/control

## [0.226.0](https://github.com/naturali-ai/engine/compare/v0.225.0...v0.226.0) (2026-12-29)

**Note:** Version bump only for package @naturali/control

## [0.225.0](https://github.com/naturali-ai/engine/compare/v0.224.1...v0.225.0) (2026-12-29)

**Note:** Version bump only for package @naturali/control

## [0.224.1](https://github.com/naturali-ai/engine/compare/v0.224.0...v0.224.1) (2026-12-29)

**Note:** Version bump only for package @naturali/control

## [0.224.0](https://github.com/naturali-ai/engine/compare/v0.223.1...v0.224.0) (2026-12-29)

### ⚠ BREAKING CHANGES

* **supervisions:** remove what no use case needs ([#3007](https://github.com/naturali-ai/engine/issues/3007))

### Features

* **control:** one kind keeps a level, and an age may come from the config ([#3009](https://github.com/naturali-ai/engine/issues/3009)) ([b311591](https://github.com/naturali-ai/engine/commit/b3115912becc73ed8673c79e1cf73f6dae135075))

### Code Refactoring

* **supervisions:** remove what no use case needs ([#3007](https://github.com/naturali-ai/engine/issues/3007)) ([b4bcbf5](https://github.com/naturali-ai/engine/commit/b4bcbf541ef11e41e2af8a0d9660599a1da24381))

## [0.223.1](https://github.com/naturali-ai/engine/compare/v0.223.0...v0.223.1) (2026-12-29)

**Note:** Version bump only for package @naturali/control

## [0.223.0](https://github.com/naturali-ai/engine/compare/v0.222.0...v0.223.0) (2026-12-28)

**Note:** Version bump only for package @naturali/control

## [0.222.0](https://github.com/naturali-ai/engine/compare/v0.221.0...v0.222.0) (2026-12-28)

### ⚠ BREAKING CHANGES

* **control:** a kind is published with `format: kind/1` and `evaluator: control/1`. A kind of another evaluator is still read and exported, and refused with `SUPERVISION_KIND_UNSUPPORTED` when asked to decide.
* **control:** the header of an export requires `config_commitment`, and an audit refuses one without it. A config that is not the one committed to diverges at the opening.

### Features

* **control:** a supervision whose config was erased is still audited ([#2992](https://github.com/naturali-ai/engine/issues/2992)) ([6de655e](https://github.com/naturali-ai/engine/commit/6de655ec0083659fae64b4fe57b664f8a9faf4d7))
* **control:** the first version of the formats is control/1, kind/1 and supervision/1 ([#2989](https://github.com/naturali-ai/engine/issues/2989)) ([d79ebdc](https://github.com/naturali-ai/engine/commit/d79ebdcdf1295680c7d7e76d12636dd181d9a4da))

## [0.221.0](https://github.com/naturali-ai/engine/compare/v0.220.0...v0.221.0) (2026-12-28)

**Note:** Version bump only for package @naturali/control

## [0.220.0](https://github.com/naturali-ai/engine/compare/v0.219.0...v0.220.0) (2026-12-28)

### ⚠ BREAKING CHANGES

* **control:** a kind is written in `kind/4`, for `control/4`: each state
  has a `meaning`, `statuses` is a list of names, `events` has no `class` and
  does not declare the clock, and every state decides `tick`. A supervision of a
  `control/3` kind is read, listed and exported, and decides nothing more.

### Features

* **control:** a state says whether a person is needed, and the clock is the core's own event ([#2961](https://github.com/naturali-ai/engine/issues/2961)) ([912ad24](https://github.com/naturali-ai/engine/commit/912ad245d6d5b05079fff352a86b8b5570b19de3))

### Bug Fixes

* **control:** a deadline goes round too, and through a state that rests ([#2972](https://github.com/naturali-ai/engine/issues/2972)) ([da9a9dd](https://github.com/naturali-ai/engine/commit/da9a9ddc19949699b18e26774918052759a5eaf3))
* **control:** a kind whose clock goes round with no evidence is refused ([#2965](https://github.com/naturali-ai/engine/issues/2965)) ([a2c44aa](https://github.com/naturali-ai/engine/commit/a2c44aa4e4e38d58fae96e0fe92b2dd52ed76ae5))
* **server:** only who may observe a reading wakes a supervision ([#2962](https://github.com/naturali-ai/engine/issues/2962)) ([310f070](https://github.com/naturali-ai/engine/commit/310f0706177429567d2471a1e7e0e4c5e8647b42))

## [0.219.0](https://github.com/naturali-ai/engine/compare/v0.218.0...v0.219.0) (2026-12-28)

**Note:** Version bump only for package @naturali/control

## [0.218.0](https://github.com/naturali-ai/engine/compare/v0.217.0...v0.218.0) (2026-12-28)

### Bug Fixes

* **control:** a reading from before the last settle crowds out no other ([#2928](https://github.com/naturali-ai/engine/issues/2928)) ([c172162](https://github.com/naturali-ai/engine/commit/c1721624210d6d050edbc4d8abe0554a469ff848))

## [0.217.0](https://github.com/naturali-ai/engine/compare/v0.216.0...v0.217.0) (2026-12-27)

**Note:** Version bump only for package @naturali/control

## [0.216.0](https://github.com/naturali-ai/engine/compare/v0.215.0...v0.216.0) (2026-12-27)

### Features

* **control:** publish what an audit answers to a changed or erased history ([#2908](https://github.com/naturali-ai/engine/issues/2908)) ([c460dc3](https://github.com/naturali-ai/engine/commit/c460dc3c3b73cdb80e12146581ef6a300b6bb9d8))

### Bug Fixes

* **control:** decide the same in whatever order a handler lists its needs ([#2904](https://github.com/naturali-ai/engine/issues/2904)) ([ee09cb5](https://github.com/naturali-ai/engine/commit/ee09cb55231c2e214c0fbcaf76538386444d46d8))

## [0.215.0](https://github.com/naturali-ai/engine/compare/v0.214.0...v0.215.0) (2026-12-27)

**Note:** Version bump only for package @naturali/control

## [0.214.0](https://github.com/naturali-ai/engine/compare/v0.213.0...v0.214.0) (2026-12-27)

**Note:** Version bump only for package @naturali/control

## [0.213.0](https://github.com/naturali-ai/engine/compare/v0.212.0...v0.213.0) (2026-12-27)

### ⚠ BREAKING CHANGES

* **control:** a record says all that its decision was made of ([#2888](https://github.com/naturali-ai/engine/issues/2888))

### Features

* **control:** a record says all that its decision was made of ([#2888](https://github.com/naturali-ai/engine/issues/2888)) ([d1ca7b2](https://github.com/naturali-ai/engine/commit/d1ca7b2be392e57f7fee98bccfc2a47dc3cc8574))

## [0.212.0](https://github.com/naturali-ai/engine/compare/v0.211.0...v0.212.0) (2026-12-27)

**Note:** Version bump only for package @naturali/control

# [0.211.0](https://github.com/naturali-ai/engine/compare/v0.210.1...v0.211.0) (2026-12-27)

### Features

* **control:** a kind says what its statuses mean, and a record all that follows ([#2866](https://github.com/naturali-ai/engine/issues/2866)) ([7727a67](https://github.com/naturali-ai/engine/commit/7727a671ea00adf89807b3b8e718283c90288a19))

### BREAKING CHANGES

* a supervised kind is `kind/2` and `control/2`: each status declares that it waits, calls a person or answers, and `confirm` is one list; `refuse`, `x`, a subject taken from an event and an executor's `principal_kind` go. A record carries `meaning`, `effect` and `action_until`, and `request_digest` goes. A kind of another evaluator is `409 SUPERVISION_KIND_UNSUPPORTED`. Kinds and supervisions of `control/1` are not converted.

## [0.210.1](https://github.com/naturali-ai/engine/compare/v0.210.0...v0.210.1) (2026-12-27)

**Note:** Version bump only for package @naturali/control

# [0.210.0](https://github.com/naturali-ai/engine/compare/v0.209.2...v0.210.0) (2026-12-27)

**Note:** Version bump only for package @naturali/control

## [0.209.2](https://github.com/naturali-ai/engine/compare/v0.209.1...v0.209.2) (2026-12-27)

### Bug Fixes

* **control:** a report seen too late keeps the reason a person is called for ([#2832](https://github.com/naturali-ai/engine/issues/2832)) ([eebd30e](https://github.com/naturali-ai/engine/commit/eebd30e689113a6942382612537ac6b41b6b09be))
* **control:** order restock up to a level instead of a quantity ([#2841](https://github.com/naturali-ai/engine/issues/2841)) ([03b1318](https://github.com/naturali-ai/engine/commit/03b1318a657c185e6e8fb6ce7722a0b5b71c4c25))

## [0.209.1](https://github.com/naturali-ai/engine/compare/v0.209.0...v0.209.1) (2026-12-26)

### Bug Fixes

* **control:** any failed check stops a change, a review keeps its person, and one digest gives one record ([#2817](https://github.com/naturali-ai/engine/issues/2817)) ([dda7681](https://github.com/naturali-ai/engine/commit/dda7681ced78e8a9dff572862ced6612ddf2eadc))
* **server:** a supervision reads the last observation by who observes, whoever else wrote later ([#2820](https://github.com/naturali-ai/engine/issues/2820)) ([b56c393](https://github.com/naturali-ai/engine/commit/b56c393554fcda7ebd0d7c26458cee2530df47d6))

# [0.209.0](https://github.com/naturali-ai/engine/compare/v0.208.0...v0.209.0) (2026-12-26)

### Bug Fixes

* **control:** a kind that is admitted runs, in bounded work, and a failure says when to look again ([#2800](https://github.com/naturali-ai/engine/issues/2800)) ([ae7cfe1](https://github.com/naturali-ai/engine/commit/ae7cfe1d96c3ea9fabafcc2ef162db81f4e1a435))
* **server:** an audit compares the supervision with its records, and a failed reading keeps the deadline ([#2803](https://github.com/naturali-ai/engine/issues/2803)) ([717f8c1](https://github.com/naturali-ai/engine/commit/717f8c1bd9b3345110c7e6e4616751aa9a7e4112))

### Features

* **server:** supervisions decide on their own when they are due ([#2773](https://github.com/naturali-ai/engine/issues/2773)) ([e01de06](https://github.com/naturali-ai/engine/commit/e01de06333a8e43bfe864a2250eaeeb3cabbd724))

# [0.208.0](https://github.com/naturali-ai/engine/compare/v0.207.1...v0.208.0) (2026-12-25)

**Note:** Version bump only for package @naturali/control

## [0.207.1](https://github.com/naturali-ai/engine/compare/v0.207.0...v0.207.1) (2026-12-25)

**Note:** Version bump only for package @naturali/control

# [0.207.0](https://github.com/naturali-ai/engine/compare/v0.206.2...v0.207.0) (2026-12-25)

**Note:** Version bump only for package @naturali/control

## [0.206.2](https://github.com/naturali-ai/engine/compare/v0.206.1...v0.206.2) (2026-12-25)

**Note:** Version bump only for package @naturali/control

## [0.206.1](https://github.com/naturali-ai/engine/compare/v0.206.0...v0.206.1) (2026-12-25)

**Note:** Version bump only for package @naturali/control

# [0.206.0](https://github.com/naturali-ai/engine/compare/v0.205.0...v0.206.0) (2026-12-25)

**Note:** Version bump only for package @naturali/control

# [0.205.0](https://github.com/naturali-ai/engine/compare/v0.204.0...v0.205.0) (2026-12-24)

**Note:** Version bump only for package @naturali/control

# [0.204.0](https://github.com/naturali-ai/engine/compare/v0.203.0...v0.204.0) (2026-12-24)

### Features

* **postgresdb:** observation and supervision tables the database keeps ([#2743](https://github.com/naturali-ai/engine/issues/2743)) ([84a7e66](https://github.com/naturali-ai/engine/commit/84a7e66e9343aa93f817f9dabe4f3647fdea2cb2))

# [0.203.0](https://github.com/naturali-ai/engine/compare/v0.202.0...v0.203.0) (2026-12-24)

### Features

* **control:** count the age of evidence from when it was measured ([#2742](https://github.com/naturali-ai/engine/issues/2742)) ([087b1fc](https://github.com/naturali-ai/engine/commit/087b1fc08d66af52c6394d441bcee0d2bdf5fd6a))
* **control:** narrow the format before anybody depends on it ([#2741](https://github.com/naturali-ai/engine/issues/2741)) ([0ee5e0d](https://github.com/naturali-ai/engine/commit/0ee5e0db0dad104217435460decca75c95808e16))

# [0.202.0](https://github.com/naturali-ai/engine/compare/v0.201.0...v0.202.0) (2026-12-24)

**Note:** Version bump only for package @naturali/control

# [0.201.0](https://github.com/naturali-ai/engine/compare/v0.200.0...v0.201.0) (2026-12-23)

**Note:** Version bump only for package @naturali/control

# [0.200.0](https://github.com/naturali-ai/engine/compare/v0.199.0...v0.200.0) (2026-12-23)

**Note:** Version bump only for package @naturali/control

# [0.199.0](https://github.com/naturali-ai/engine/compare/v0.198.0...v0.199.0) (2026-12-23)

**Note:** Version bump only for package @naturali/control

# [0.198.0](https://github.com/naturali-ai/engine/compare/v0.197.0...v0.198.0) (2026-12-23)

### Features

* **control:** audit the history of a line offline ([#2716](https://github.com/naturali-ai/engine/issues/2716)) ([1ecc203](https://github.com/naturali-ai/engine/commit/1ecc2032eaaf5ca2439797a1b53a45ba1f4526f2))

# [0.197.0](https://github.com/naturali-ai/engine/compare/v0.196.0...v0.197.0) (2026-12-23)

### Features

* **control:** evaluate strict expressions for supervisory control ([#2671](https://github.com/naturali-ai/engine/issues/2671)) ([9227eaf](https://github.com/naturali-ai/engine/commit/9227eaf2cb89dd0cb27a52ff241f9645ae8a9050))
* **control:** validate kinds, configs and who may send an event ([#2674](https://github.com/naturali-ai/engine/issues/2674)) ([0bd625f](https://github.com/naturali-ai/engine/commit/0bd625f25b925003e07d214d257bc8a57cffcbf0))
