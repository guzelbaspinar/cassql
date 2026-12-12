# cassql — release checklist (fetch-kit model)

Package: **`@guzelbaspinar/cassql`** (scoped, public). GitHub: **guzelbaspinar/cassql**. Workflow: `.github/workflows/publish.yml`.

The unscoped name `cassql` is blocked by npm (too similar to `mssql` / `casual`); use the scoped name above.

## One-time: first npm version (before Trusted Publisher)

Trusted Publisher on npmjs.com requires the package to exist.

```bash
npm login
npm run verify
npm publish --access public
npm view @guzelbaspinar/cassql version   # expect 0.1.0
```

## One-time: npm Trusted Publisher (OIDC, no `NPM_TOKEN`)

After **0.1.0** is visible on https://www.npmjs.com/package/@guzelbaspinar/cassql:

npmjs.com → **@guzelbaspinar/cassql** → Settings → **Trusted Publisher** → GitHub Actions:

| Field | Value |
|--------|--------|
| Organization or user | `guzelbaspinar` |
| Repository | `cassql` |
| Workflow filename | `publish.yml` |

**Allowed actions (match fetch-kit):** leave **Allow `npm publish`** unchecked. CI runs `npm stage publish --access public`, then you approve with 2FA on npmjs.com or via `npm stage approve`.

> **Why this matters:** npm accepts `stage publish` over OIDC only while direct publishing is
> disabled for the Trusted Publisher. Up to 1.0.0 this box was checked on cassql, so every
> `stage publish` returned **403** and the old workflow silently fell back to `npm publish` —
> releases went live without approval. Since 2.0.0 the workflow has no fallback: with the box
> checked the publish job fails (nothing is released) until it is unchecked.

**Publishing access:** align with fetch-kit (**Require two-factor authentication or a granular access token with bypass 2FA enabled**).

Do **not** add `NPM_TOKEN` to GitHub Secrets for this repo.

## GitHub: `main` ruleset (same as fetch-kit)

Repository **Rules → Protect main** (ruleset):

- PR required (0 approvals; unattributed-change rule on)
- Required checks: `test (24.x)`, `test (26.x)`, `coverage` (strict / up to date).
  **Update the ruleset when the CI matrix changes** — required checks are matched by job name,
  so a renamed job (e.g. `test (20.x)` → `test (24.x)`) leaves PRs waiting forever.
- Block branch deletion, non-fast-forward pushes, direct updates without PR
- Repository admin bypass for your user (emergency only)

Classic branch protection was removed in favor of this ruleset.

## Routine release (1.0.0+)

1. Bump `version` in `package.json` and `package-lock.json`.
2. Update `CHANGELOG.md`.
3. Open a PR to `main` → wait for **CI** (`test (24.x)`, `test (26.x)`, `coverage`, `live (...)`).
4. Merge, then create a GitHub **Release** with tag `vX.Y.Z` matching `package.json`.
5. **Publish** workflow stages to npm → approve on npmjs.com or `npm stage approve` (2FA).

Emergency: **Actions → Publish → Run workflow** (`workflow_dispatch`). The job only runs
when dispatched from `main` or a `v*` tag; runs from other branches are skipped.

## Supply-chain notes

- GitHub Actions are pinned to commit SHAs (the `# vN` comment shows the tag). To update,
  resolve the new tag with `gh api repos/<owner>/<action>/commits/<tag> --jq .sha`.
- `package.json` `overrides` (e.g. `adm-zip`, a transitive dependency of `cassandra-driver`)
  only apply to **this repository's own install** (dev/CI). npm does not apply a library's
  overrides to its consumers: applications installing cassql get whatever
  `cassandra-driver` resolves. Remove the override once the driver ships a fixed range.
- CI job `live (...)` runs `tests/security/live` against Cassandra 4.1, Cassandra 5.0 and
  ScyllaDB 2026.4. It is the evidence behind the README "Compatibility" table; consider adding
  it to the required checks of the `main` ruleset. Locally:
  `CASSQL_LIVE=127.0.0.1:9042 npx vitest run -c tests/security/live/vitest.config.ts`.
- **Node.js policy:** `engines.node` covers only Node lines that are still supported upstream
  (https://github.com/nodejs/Release). Since 2.0.0 that is `>=24` (Node 24 LTS until
  2028-04-30, Node 26 LTS until 2029-04-30); CI tests every line in `engines`, and coverage /
  live / publish run on 24 (publish is pinned to an exact 24.x release). Raising the minimum is
  a breaking change: do it in a major release once the oldest line reaches end-of-life.
- Dev tooling: vitest 5, tsup 9, @types/node pinned to the minimum Node line (24). `npm audit`
  is clean, dev dependencies included.
- `npm run lint` type-checks `src/` and, via `tsconfig.test.json`, all test files.
- `npm run verify` (run by `prepublishOnly`) enforces the coverage thresholds in
  `vitest.config.ts` (`test.coverage.thresholds`), including the security suite in
  `tests/security/`.
