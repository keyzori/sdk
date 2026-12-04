# Repository Guidelines

`keyzori/sdk` is the standalone TypeScript SDK and HTTP wire-type package (`keyzori`) for the [Keyzori](https://github.com/keyzori/Keyzori) licence-key management API.

## Structure

- `src/`: SDK runtime (`index.ts`, `KeyzoriClient.ts`, `http.ts`, `version.ts`) and zero-dependency public wire types (`src/types/{index,http,metadata,usage,validation}.ts` plus generated `src/types/generated/http.d.ts`).
- `openapi/`: Committed `openapi.json` snapshot and `source.json` provenance metadata from published `keyzori/Keyzori` releases.
- `tooling/`: Isolated `openapi-typescript` generator workspace (`typescript` 5.x, kept separate from the root TypeScript 7 compiler).
- `scripts/`: `doctor.ts`, `check.ts`, `sync-openapi.ts`, `verify-server-parity.ts`, `build.ts`, and `check-package.ts`.
- `tests/unit/`: Unit tests, compile-time bidirectional contract proofs, and lockstep version-parity tests.
- `tests/consumer/`: Packed-tarball positive, negative, and dual-runtime (Bun + Node) consumer fixtures.
- `.github/`: CI, CodeQL, OpenAPI sync, and lockstep release + npm OIDC publishing workflows and scripts.

## Commands

Use the Bun canary pinned by `.bun-version` and `.bun-revision`, and `bunx --bun` instead of npm/npx.

- `bun install --frozen-lockfile` and `bun install --frozen-lockfile --cwd tooling`: install locked dependencies.
- `bun run doctor`: verify runtime revision and direct dependency pins.
- `bun run typecheck`: TypeScript type checking.
- `bun run lint`: native linter (warnings fail).
- `bun run fmt <paths>` / `bun run format:check`: native formatter.
- `bun run spec:sync --tag <v3.x.y>` / `bun run spec:check`: synchronise or verify the OpenAPI snapshot, SDK version, and generated declarations.
- `bun scripts/verify-server-parity.ts`: verify live lockstep version and `SHA256SUMS` parity against the latest published `keyzori/Keyzori` release.
- `bun run test`: unit, contract, and parity tests.
- `bun run build`: emit `dist/` bundle, `.d.ts` declarations, and consumer `dist/package.json`.
- `bun run check:package`: verify packed tarball contents, consumer type checks, and Bun + Node 24+ runtime behaviour.
- `bun run check`: run all offline checks end to end.

## Code, versioning, and packaging rules

Use tabs, double quotes, and extensionless TypeScript imports. Keep `KeyzoriClient` as the sole runtime export from `keyzori`, with zero runtime dependencies. Never leak API keys, authorisation headers, request bodies, or raw upstream response text in error messages.

`dist/package.json` emitted by `scripts/build.ts` must never include `engines`, `packageManager`, `dependencies`, or `devDependencies` so Node 24+ and Bun consumers install cleanly.

`keyzori/sdk` must stay in strict lockstep version parity with `keyzori/Keyzori`. The published `keyzori/Keyzori` release tag is the sole version authority: `package.json` `version`, `src/version.ts` `SDK_VERSION`, `openapi/source.json` `tag`, `openapi/openapi.json` `info.version`, and the latest published `keyzori/Keyzori` release must match exactly. Every SDK HTTP request must send `X-Keyzori-Client-Version: <SDK_VERSION>`. Never merge `"source": "local"` or bootstrap OpenAPI snapshots to `main`.

## Delivery

Use Conventional Commits; Husky runs commitlint. Stage only task changes after reviewing git status and the diff. Update affected types, tests, and documentation alongside API or packaging changes. Never commit secrets or local configuration. Follow [SECURITY.md](SECURITY.md) for private vulnerability reports.
