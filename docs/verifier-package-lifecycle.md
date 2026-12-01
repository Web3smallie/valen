# Verifier package lifecycle (MCP Phase 2)

How the standalone `verifier/` package is built, consumed by the backend
through a local `file:` dependency, and verified bit-for-bit. The verifier
keeps zero imports from `backend/src/*`; the dependency flows one way.

## Layout and published surface

- Source: `verifier/src/**` (Concordium checks, Arc checks, card fetch,
  `borrower/verifyBorrower`).
- Build output: `verifier/dist/**` — compiled JS plus `.d.ts` declarations
  (`declaration: true` in `verifier/tsconfig.build.json`). `dist/` is
  gitignored and rebuilt, never committed.
- Distributable set (`files` in `verifier/package.json`): `dist/**`,
  `pins/**`, `README.md`, plus `package.json` itself. Source, tests,
  logs, and local run output are never packed.
- Supported import surface (`exports` in `verifier/package.json`):
  `valen-verifier` (root: service checks and the full borrower surface
  including `verifyBorrower`) and `valen-verifier/borrower/verifyBorrower`.
  `dist/borrower/cli.js` ships as a build artifact but is not exported;
  the CLI runs from source via `npm run verify:borrower --prefix verifier`.

## The integrity gate

`backend/scripts/check-verifier-dep.mjs` (pure node, zero dependencies)
runs automatically before every backend test and build via the `pretest`
and `prebuild` scripts in `backend/package.json`. It fails closed (exit 1)
on any discrepancy:

0. **Declaration**: `backend/package.json` must declare
   `"valen-verifier": "file:../verifier"` resolving to `verifier/`.
1. **Metadata**: installed `name`/`version`/`main`/`types`/`exports` are
   deep-equal to the source `package.json` (catches version drift and
   changed exports/entry points).
2. **Freshness**: the verifier's pinned `tsc` rebuilds `dist/` into a temp
   dir; the fresh emit must be byte-identical to `verifier/dist/` (same
   file set, same bytes). tsc emit is deterministic for fixed inputs, so
   any difference means `dist/` is stale or hand-edited. This is the live
   risk under npm's `file:` symlink semantics (verified on npm 10.8.2:
   `node_modules/valen-verifier` is a symlink to `../verifier`, so the
   installed copy cannot go stale but `dist/` can). Detects stale JS,
   missing `.d.ts` files, and stale emitted artifacts.
3. **Packaging**: `npm pack` the source, extract, and byte-compare every
   packed file against the installed copy (comparison is over extracted
   contents, never tarball bytes). Missing or changed files always fail;
   extra installed files fail in copy mode (exact set required) and pass
   in symlink mode (where `src/`, `test/`, … are expected extras). This
   catches stale installed copies under any npm materialization.
4. **Entry points**: every `exports`/`main`/`types` target exists in the
   packed set.

A successful run prints the packed file count, the install mode, and a
deterministic package-content hash (sha256 over sorted path + NUL + bytes),
e.g. `packed files: 39`.

`npm_config_cache` is redirected to a temp dir for the child `npm pack`
so the gate never depends on a shared or read-only npm cache.

## Reproducible sequences

Fresh checkout (same locally and in CI):

```sh
npm install --prefix verifier --no-audit --no-fund
npm run build --prefix verifier     # emits dist/ + .d.ts
npm test --prefix verifier          # offline suites
npm install --prefix backend --no-audit --no-fund
npm run typecheck --prefix backend  # runs the gate? No — see below
npm test --prefix backend           # pretest gate runs first
npm run build --prefix backend      # prebuild gate runs first
```

Note: `typecheck` has no gate (tsc reads whatever is installed); `test`
and `build` always verify first.

After changing verifier sources:

```sh
npm run build --prefix verifier     # refresh dist/
npm test --prefix backend           # gate re-verifies; no reinstall needed
```

No reinstall is needed under symlink semantics: the gate compares the
current source build against the install. If npm ever materializes the
dependency as a copy, re-run the backend install, and gate 3 enforces it.

CI (`.github/workflows/test.yml`, `backend` job) runs the same order:
install verifier → build verifier → test verifier → install backend →
typecheck → test. The verifier is built before the backend install
because the install snapshots (or links) the current tree including
`dist/`.

## Tests

- `backend/scripts/check-verifier-dep.test.ts`: 11 fixture tests in temp
  dirs with stubbed pack/rebuild (matching packages, stale JS, missing
  `.d.ts`, extra/missing/changed files, changed exports, version
  mismatch, symlink-mode extras, missing entry point, missing file:
  declaration). The real `node_modules` tree is never mutated.
- `backend/src/mcp/verifierDep.test.ts`: export-surface assertions —
  `verifyBorrower` and its input/error helpers resolve from the installed
  package root and subpath, and the shipped `.d.ts` types check.
- Live negative probes (disposable `/tmp` copies, real `npm pack` + real
  `tsc`): a one-line source change fails with
  `changed-in-dist (1): config.js`; a copy-mode extra file fails with
  `extra-in-installed (1): dist/rogue.js`.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `verifier dist/ is stale` | sources changed without rebuild | `npm run build --prefix verifier` |
| `installed … differs from the packed package` | copy-mode install is old | re-run backend `npm install` |
| `not found at …/node_modules/valen-verifier` | backend never installed | `npm install --prefix backend` |
| `verifier TypeScript compiler not found` | verifier deps missing | `npm install --prefix verifier` |
| `must declare "valen-verifier": "file:…"` | dep removed/renamed | restore the declaration |

## Known follow-ups (not Phase 2 scope)

- Committed lockfiles exist (`backend/`, `verifier/`, `frontend/`) but are
  stale (the backend lock still says `"name": "backend"`) and CI does not
  use them (plain `npm install`; the "no lockfile" CI comment is outdated).
  Reconciling the lockfiles with the declared dependencies is a separate
  decision. A regeneration side effect from this phase's backend install
  was reverted to keep the change set intentional-only.
- Backend `@concordium/*` direct dependencies are currently undeclared
  (pre-existing gap, exposed 2026-12-01 when a backend reinstall pruned
  the extraneous copies; the pruned versions are not recorded anywhere in
  the tree). Declaring them with pinned versions is required before
  backend typecheck/tests can pass; versions need owner approval because
  the SDK governs transaction serialization. Consistent candidate:
  `@concordium/web-sdk 12.0.3` (the verifier's exact pin, whose dependency
  range covers the other two pruned packages), pending your confirmation.
