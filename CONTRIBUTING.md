# Contributing

This repository contains the official TypeScript SDK and HTTP wire types for [Keyzori](https://github.com/keyzori/Keyzori), published to npm as `keyzori`.

## Strict lockstep versioning

`keyzori/sdk` is locked to the exact published release version of `keyzori/Keyzori`. The SDK never versions independently and cannot release ahead of or behind the latest published `keyzori/Keyzori` release.

Running `bun run spec:sync --tag <v3.x.y>` verifies that `keyzori/Keyzori@<v3.x.y>` is a published (non-draft) release, verifies `openapi.json` against `SHA256SUMS`, updates `package.json` `version`, `src/version.ts` (`SDK_VERSION`), `openapi/openapi.json`, `openapi/source.json`, and `src/types/generated/http.d.ts` together, and formats the result. Both CI (`ci.yml`) and release publication (`release.yml`) run `bun scripts/verify-server-parity.ts` to enforce live lockstep parity.

## Development runtime

Development and verification use the pinned Bun canary from `.bun-version` and `.bun-revision`, plus Node 24+ for consumer packaging verification.

```sh
test "$(bun --revision)" = "$(cat .bun-revision)"
bun install --frozen-lockfile
bun install --frozen-lockfile --cwd tooling
bun run check
bun scripts/verify-server-parity.ts
```

To install the pinned Bun canary into a separate prefix without replacing your global Bun installation, follow [the CI bootstrap](.github/actions/setup-bun/action.yml): set `BUN_INSTALL`, `BUN_INSTALL_GLOBAL_DIR`, and `BUN_INSTALL_BIN` to a private directory, run `bun add --global --trust "bun@$(cat .bun-version)"`, and put `BUN_INSTALL_BIN` first on `PATH`.

## Commands

- `bun run doctor`: verify the selected Bun revision and direct dependency pins.
- `bun run typecheck`: run TypeScript type checking across source, scripts, and tests.
- `bun run lint`: run Bun's native linter with warnings treated as errors.
- `bun run format:check` / `bun run fmt`: check or apply Bun's native formatter.
- `bun run spec:check`: verify offline version parity (`package.json`, `openapi/source.json`, `openapi/openapi.json`), SHA-256 integrity, and deterministic generation of `src/types/generated/http.d.ts`.
- `bun scripts/verify-server-parity.ts`: verify live lockstep parity against the latest published `keyzori/Keyzori` release and its `SHA256SUMS`.
- `bun run spec:sync --tag <v3.x.y>`: verify a published `keyzori/Keyzori` release, synchronise `package.json`, `openapi/openapi.json`, `openapi/source.json`, and `src/types/generated/http.d.ts`.
- `bun run spec:sync --local [path]`: test against a local server `openapi.json` during development. Local specs are rejected by `spec:check` and cannot be merged to `main`.
- `bun run test`: run unit, contract, and version-parity tests.
- `bun run build`: bundle `dist/index.js`, emit portable `NodeNext` declarations, and stage `dist/package.json` without repository-only Bun canary engine locks.
- `bun run check:package`: pack `dist/`, inspect tarball contents, and verify consumer type checking (`NodeNext` and `bundler` with `skipLibCheck: false`), negative type fixtures, and runtime behaviour on both Bun and Node 24+.
- `bun run check`: run the complete offline verification suite.

## Formatting, linting, and commits

Code uses tabs, double quotes, and extensionless TypeScript imports, configured in `bunfig.toml` and `.editorconfig`. Keep zero runtime dependencies in the published package.

Use Conventional Commits (enforced via Husky and commitlint). Describe behaviour, verification, and any breaking changes clearly. Report security issues privately through [SECURITY.md](SECURITY.md).
