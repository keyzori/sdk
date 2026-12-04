# keyzori

Official TypeScript SDK and HTTP wire types for [Keyzori](https://github.com/keyzori/Keyzori).

Use this package in your product backend. Your backend holds the Keyzori API key, calls Keyzori over HTTP, and decides what a valid licence unlocks. Never embed a Keyzori API key in browser, desktop, or mobile client code.

## Install

```sh
bun add keyzori@beta
```

Or with npm on Node 24+:

```sh
npm install keyzori@beta
```

## Quick start

```ts
import { KeyzoriClient } from "keyzori";
import type { ValidationResponse } from "keyzori/types";

const keyzori = new KeyzoriClient({
  baseUrl: process.env.KEYZORI_URL ?? "http://127.0.0.1:6284",
  apiKey: process.env.KEYZORI_API_KEY!,
});

const decision = await keyzori.validate(licence);
const scopedDecision = await keyzori.validate(licence, {
  userId: session.keyzoriUserId,
  expectedGroupId: config.groupId,
});

const receipt = await keyzori.consume({
  licenseId: exportJob.licenseId,
  usage: { exports: "1" },
  idempotencyKey: exportJob.id,
});
```

## Backend configuration

`new KeyzoriClient({ baseUrl, apiKey })` requires both fields and performs no network request during construction:

- `baseUrl`: Absolute `http:` or `https:` URL for your Keyzori instance, optionally including a reverse-proxy path prefix (for example `https://licensing.example.com/keyzori`). Use HTTPS for remote deployments and loopback HTTP only for local development. Embedded credentials, query strings, and fragments are rejected.
- `apiKey`: Enabled backend API key (`Bearer` token). Scope it to `licenses:validate` for `validate()` and `usage:consume` (plus group authority) for `consume()`.

## Result and error semantics

- `validate(licence, context?)`: Posts `licence` to `POST /validate` with optional `expectedGroupId` (`undefined`, `null` for ungrouped licences, or a group UUID), `userId`, and `hardwareId`. Returns `{ valid, code }`. Recognised denials such as `LICENSE_EXPIRED` resolve normally with `valid: false` and leave usage counters untouched.
- `consume(input)`: Sends `POST /licenses/consume` with `idempotencyKey` in the `Idempotency-Key` header. Returns the checked `ConsumptionReceipt` (`id`, `licenseId`, `consumedAt`, `replayed`, `entries`) preserving exact decimal strings for meter amounts and balances.
- **Stable retry keys**: `consume()` performs a single HTTP request per call and never retries automatically. Pass a stable logical operation ID as `idempotencyKey` so your backend can safely retry with the exact same payload and key after a lost response. A backend holding `usage:read` can also query historical receipts directly over HTTP.
- **Errors**: HTTP error responses throw an `Error` exposing sanitised `code`, `status`, `retryable`, and `requestId` (when supplied by the server). Network failures, 5-second timeouts, refused redirects, and malformed responses throw a transport or protocol `Error`. Error messages never include API keys, authorisation headers, request bodies, or raw upstream response text.

## Shared HTTP types

Import raw OpenAPI route maps and wire contracts without any runtime footprint from `keyzori/types`:

```ts
import type {
  ConsumeInput,
  ConsumptionReceipt,
  paths,
  ValidationDecision,
  ValidationResponse,
} from "keyzori/types";
```

## Versioning

`keyzori` follows strict lockstep version parity with [keyzori/Keyzori](https://github.com/keyzori/Keyzori). Each published SDK version matches the exact published server release tag and OpenAPI specification SHA-256. Every HTTP request automatically sends `X-Keyzori-Client-Version` set to the installed package version; servers reject clients that fall behind their configured `KZ_MAX_CLIENT_VERSION_LAG` window with HTTP `426` (`CLIENT_VERSION_UNSUPPORTED`).
