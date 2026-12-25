---
paths:
  - "lerna.json"
  - "CHANGELOG.md"
  - ".github/workflows/**"
---

# Release Process

## Steps

1. Open a release PR (`release/vX.Y.Z` → `main`) titled `chore(release): …`.
   `pr.yml` runs the same jobs on it as on any PR, including `Release
   Lockfile` (frozen install); `main.yml` refuses to tag on a lockfile a
   frozen install rejects.
2. **Squash-merge.** `main.yml`'s first job, which every other needs, gates on
   `startsWith(head_commit.message, 'chore(release):')`; a merge commit
   (`Merge pull request …`) silently skips the release. Confirm the `main.yml`
   run ran, then that the artifacts exist:
   `https://hub.docker.com/v2/repositories/naturali/engine/tags/<version>` and
   `https://registry.npmjs.org/@naturali/engine-sdk/latest`.
3. `main.yml`: `release-test-gate` → build/smoke/tutorials → `push-release-tag`
   → `build-release` → `release` (npm publish via OIDC trusted publishing +
   website deploy) and `publish-docker`, in parallel. `release` holds the
   publishing credentials, so it runs no dependency script and only ships what
   `build-release` built. The gate skips the test jobs only when the release
   commit is version bumps and changelogs on a tree whose PR run passed every
   job; anything else (lockfile change, `package.json` edit beyond `version`,
   last PR merged while behind `main`) runs them.

### A release that tightens a formation-declarable schema

A change that makes a `*ResourceProperties` schema or a formation module's
checks refuse what it accepted breaks the stored templates that declare it.
Its migration rewrites each such stored template to the accepted form, or the
release notes name what to fix: an unmigrated template is reported on
`template_errors` (`get-formation`) and `deployed_template_errors`
(`plan-formation`) and refused on the next deploy that sends it.

### npm trusted publishing

No `NPM_TOKEN`; `id-token: write` on the `release` job. Each package registers
`naturali-ai` / `engine` / `main.yml` as trusted publisher on npmjs.com: update it there
before renaming `main.yml` or adding a package. A missing publisher is `404` on
the OIDC exchange (`ERR_PNPM_AUTH_TOKEN_EXCHANGE`), then `404` on the `PUT`.

## Cutting a release from a session

```bash
git fetch --tags origin                      # lerna needs the last tag
pnpm lerna version --yes --no-push           # or: patch | minor | major
git tag -d "v$(node -p "require('./lerna.json').version")"  # CI tags the squash commit
git checkout -b release/vX.Y.Z
git push -u origin release/vX.Y.Z            # then open the PR
```

Always `--no-push`: branch protection blocks direct pushes to `main`.

### `--dry-run` still writes files

It skips only commit/tag/push; `lerna.json`, every `package.json` and
`CHANGELOG.md` are bumped, so a later real run bumps twice. After any dry run:

```bash
git checkout -- . && git status --porcelain   # must print nothing
```

Before the real run, lerna's "current project version" must equal
`git describe --tags --abbrev=0`. If a double bump already committed:
`git tag -d v<version> && git reset --hard origin/main`, then redo.

## Breaking changes

A breaking change carries both, always:

- `!` before the colon in the PR title, for the reader.
- A `BREAKING CHANGE: <what breaks>` footer in a commit message of the PR, for
  `lerna version`: a minor bump while the version is 0.x. The squash body is the
  commit messages, never the PR description.

`!` alone gives a patch bump and no CHANGELOG entry, because lerna's default
preset, `angular`, reads no `!`. Before squash-merging a breaking PR, confirm
the title has the `!` and a commit in it carries the footer.
