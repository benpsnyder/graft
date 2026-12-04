# Development, architecture and releases

Contributions are welcome: see [`CONTRIBUTING.md`](../CONTRIBUTING.md), and report security issues by opening an issue ([`SECURITY.md`](../SECURITY.md)). For the current project state, design decisions and open work, see [`handoff.md`](handoff.md).

## Packages

| Package | State | Purpose |
|---|---|---|
| [`@graftsync/spec`](../packages/spec) | ✅ implemented | `graft.md` schema (zod), parser and validator, comment-preserving editor, starter template. |
| [`@graftsync/core`](../packages/core) | ✅ implemented | See the list below. |
| [`@graftsync/cli`](../packages/cli) | ✅ implemented | `graft` command for humans and CI. |
| [`@graftsync/skill`](../packages/skill) | ✅ implemented | [`SKILL.md`](../packages/skill/SKILL.md) teaching agents the sync loop. |
| [`packages/action`](../packages/action) | ✅ implemented | GitHub Action: poll upstream versions, run sync, open PRs, and hand failures to your agent. |
| [`@graftsync/adapter-patch`](../packages/adapters/patch) | ✅ implemented | The `patch` mechanism and its appliers (pnpm, npm, bun, yarn, built-in, patch-package, vendor, cargo-vendor, go-replace, wheel-vendor). |
| [`@graftsync/adapter-fork`](../packages/adapters/fork) | ✅ implemented | The `fork` mechanism: commits on a fork, rebased, built and packed per upstream version, or (repo mode) rebased and verified in place. |

`@graftsync/core` contains:

- the `MechanismAdapter` and `Ecosystem` interfaces and the project loader,
- upstream sources for npm, Cargo, Go, PyPI and local directories,
- the command runner (generators, installs, fork builds),
- scoped diffs and transactional workspace rollback,
- `recordVariant`, which narrows ranges and never edits existing variants,
- status, `sync`, `init`/`add` scaffolding, `outdated`, and `replay`.

All logic lives in `core` and the adapters. The CLI is a thin front-end over those functions; the GitHub Action and agents drive Graft through it.

## Writing a mechanism adapter

A mechanism plugs in by implementing `MechanismAdapter` from `@graftsync/core`:

```ts
interface MechanismAdapter {
  name: string;
  apply(ctx: GraftContext, options?: ApplyOptions): Promise<ApplyResult>;
  checkAnchors(ctx: GraftContext, version: string): Promise<AnchorReport>;
  checkInstalled?(ctx: GraftContext, version: string): Promise<InstalledCheckReport>;
  scopeDiff(ctx: GraftContext, from: string, to: string): Promise<ScopedDiff>;
  beforeInstall?(ctx: GraftContext, version: string): Promise<void | { install?: 'reinstall' }>;
  afterInstall?(ctx: GraftContext, version: string): Promise<void>;
  applyInstalled?(ctx: GraftContext): Promise<InstalledApplyReport>;
  validateVariant?(ctx: GraftContext, variant: ResolvedVariant): Promise<void>;
  exclusivePerPackage?: boolean;
  variantExtension?: string;
  variantTemplate?(graft: { id: string; targets?: string[]; package: string }): string;
  scaffoldFrontmatter?(graft: { id: string; package: string; version: string }): Record<string, unknown>;
}
```

Every adapter must follow these rules:

1. **Fail loudly on no-match.** An anchor that's missing or matches ambiguously is an error. A graft must never silently apply nothing.
2. **Anchor by behavior.** Prefer stable exported symbols over the shape of the code, and never match on formatting.
3. **Add variants, don't rewrite them.** Older version ranges keep their variants and tests.
4. **Diff what the mechanism sees.** Work on the pristine upstream artifact the mechanism modifies, never the installed copy: the published package for `patch`, the upstream source at the release tag for `fork`.

## Local setup

Requires Node 22.22+, 24.15+, or 26+ (or Bun 1.4+ for running the CLI/tests) and pnpm 10. All Graft packages are ESM only: import them with `import`; `require()` is not supported.

```sh
pnpm install
pnpm build                                        # tsc -b across the workspace
pnpm dist                                         # build the standalone bundled CLI + Action into .dist-branch/
pnpm test                                         # vitest on Node
bun --bun node_modules/vitest/vitest.mjs run      # vitest + CLI on Bun (>= 1.4)
pnpm test:eval                                    # agent eval suite (see evals/README.md)
pnpm lint                                         # oxlint
pnpm format                                       # oxfmt (pnpm format:check in CI)
pnpm graft status
```

## Releasing

Graft is distributed from the **`latest` branch** as a single zero-dependency bundled CLI (alongside `packages/action` and `SKILL.md`), stamped with a compact UTC timestamp (`YYYYMMDDTHHMMSSZ`, `package.json` version `0.0.0-<timestamp>`) instead of publishing semver releases to npm.

1. Run the **Release** workflow manually from the Actions tab (or `gh workflow run release.yml`) on `main`. It doesn't run on push, and supports a `dry_run` input.
2. The workflow builds the workspace (`pnpm build`), runs `tools/release/build-dist.mjs` to bundle `packages/cli` with Rolldown into a standalone `dist/bin.js` alongside `dist/SKILL.md`, `packages/action/`, `packages/skill/SKILL.md`, `skills/graft-sync/SKILL.md`, `.claude-plugin/`, `LICENSE`, and a link-rewritten `README.md` (`tools/package-readme`, pointing links and images at the source commit), writes `SHA256SUMS.txt`, and smoke-tests `dist/bin.js --version` and `dist/bin.js check`.
3. `actions/attest@v4` generates a Sigstore-signed SLSA build provenance attestation for the subjects in `SHA256SUMS.txt`, then `tools/release/publish-branch.mjs` commits that tree onto the `latest` branch via git plumbing (linear history, fast-forward), tags the commit with the UTC timestamp (`YYYYMMDDTHHMMSSZ`), pushes both refs, and creates a GitHub release attaching `SHA256SUMS.txt` and linking the source commit, dist commit, workflow run, and attestation.

Users install or run Graft via `github:brandonroberts/graft#latest` (or pin `#<timestamp>` / `#<sha>`), and use `brandonroberts/graft/packages/action@latest` (or `@<timestamp>`), which automatically uses the bundled `dist/bin.js` shipped alongside it.

## Roadmap

- **M0 — Spec and skeleton:** schema, parser, validator, adapter interface, `graft init/add/status`. *(Done.)*
- **M1 — First mechanism adapter, with a design partner.** Capture one real modification as a graft, with Invariants its project's tests cover. *(The `patch` adapter is done and dogfooded on pacote, semver and yaml; an external design partner is still to come.)*
- **M2 — Deterministic first pass in CI:** `graft check/diff/sync/verify`, reports, and a GitHub Action that opens PRs when everything passes. *(Done.)*
- **M3 — Agent path:** agent-facing CLI commands, skill file, and the action's hand-off to an agent. Evaluated by replaying historical prereleases. *(The CLI commands, skill, Action hand-off, and Vitest eval harness in [`evals/`](../evals) are done; running the eval against real coding agents with API credentials is pending. The brief's MCP server was built and then removed: agents use the CLI.)*
- **M4 — Second, unrelated mechanism,** to prove the abstraction generalizes. Spec v1 is frozen only after this. *(The `fork` mechanism is done: git commits on a fork, rebased, built and packed per upstream version, using the same adapter interface. Freezing spec v1 is still open.)*
