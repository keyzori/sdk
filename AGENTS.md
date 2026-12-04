# Repository Guidelines

`keyzori/sdk` is the standalone TypeScript SDK and HTTP wire-type package (`keyzori`) for the [Keyzori](https://github.com/keyzori/Keyzori) licence-key management API.

## Structure

- `src/`: SDK runtime (`index.ts`, `KeyzoriClient.ts`, `http.ts`) and zero-dependency public wire types (`src/types/{index,http,metadata,usage,validation}.ts` plus generated `src/types/generated/http.d.ts`).
- `openapi/`: Committed `openapi.json` snapshot and `source.json` provenance metadata from published `keyzori/Keyzori` releases.
- `tooling/`: Isolated `openapi-typescript` generator workspace (`typescript` 5.x, kept separate from the root TypeScript 7 compiler).
- `scripts/`: `doctor.ts`, `check.ts`, `sync-openapi.ts`, `build.ts`, and `check-package.ts`.
- `tests/unit/`: Unit tests and compile-time bidirectional contract proofs.
- `tests/consumer/`: Packed-tarball positive, negative, and dual-runtime (Bun + Node) consumer fixtures.
- `.github/`: CI, CodeQL, OpenAPI sync, and Release Please + npm OIDC publishing workflows and scripts.

## Commands

Use the Bun canary pinned by `.bun-version` and `.bun-revision`, and `bunx --bun` instead of npm/npx.

- `bun install --frozen-lockfile` and `bun install --frozen-lockfile --cwd tooling`: install locked dependencies.
- `bun run doctor`: verify runtime revision and direct dependency pins.
- `bun run typecheck`: TypeScript type checking.
- `bun run lint`: native linter (warnings fail).
- `bun run fmt <paths>` / `bun run format:check`: native formatter.
- `bun run spec:sync --tag <v3.x.y>` / `bun run spec:check`: synchronise or verify the OpenAPI snapshot and generated declarations.
- `bun run test`: unit and contract tests.
- `bun run build`: emit `dist/` bundle, `.d.ts` declarations, and consumer `dist/package.json`.
- `bun run check:package`: verify packed tarball contents, consumer type checks, and Bun + Node 24+ runtime behaviour.
- `bun run check`: run all checks end to end.

## Code and packaging rules

Use tabs, double quotes, and extensionless TypeScript imports. Keep `KeyzoriClient` as the sole runtime export from `keyzori`, with zero runtime dependencies. Never leak API keys, authorisation headers, request bodies, or raw upstream response text in error messages.

`dist/package.json` emitted by `scripts/build.ts` must never include `engines`, `packageManager`, `dependencies`, or `devDependencies` so Node 24+ and Bun consumers install cleanly.

Do not merge `"source": "local"` OpenAPI snapshots to `main`; always synchronise from a published `keyzori/Keyzori` release tag verified against `SHA256SUMS`.

## Delivery

Use Conventional Commits; Husky runs commitlint. Stage only task changes after reviewing git status and the diff. Update affected types, tests, and documentation alongside API or packaging changes. Never commit secrets or local configuration. Follow [SECURITY.md](SECURITY.md) for private vulnerability reports.
