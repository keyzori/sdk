import { afterEach, describe, expect, test } from "bun:test";
import pkg from "../../package.json";
import * as sdk from "../../src/index";
import { KeyzoriClient } from "../../src/index";
import type { ValidationContext } from "../../src/types";
import { SDK_VERSION } from "../../src/version";

type CapturedRequest = {
	method: string;
	path: string;
	authorization: string | null;
	clientVersion: string | null;
	idempotencyKey: string | null;
	contentType: string | null;
	body: unknown;
};

const servers: Array<ReturnType<typeof Bun.serve>> = [];

function startFixture(
	handler: (
		req: Request,
		captured: CapturedRequest,
	) => Response | Promise<Response>,
) {
	const requests: CapturedRequest[] = [];
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const text = await req.text();
			const captured: CapturedRequest = {
				method: req.method,
				path: url.pathname,
				authorization: req.headers.get("authorization"),
				clientVersion: req.headers.get("x-keyzori-client-version"),
				idempotencyKey: req.headers.get("idempotency-key"),
				contentType: req.headers.get("content-type"),
				body: text.length > 0 ? (JSON.parse(text) as unknown) : undefined,
			};
			requests.push(captured);
			return handler(req, captured);
		},
	});
	servers.push(server);
	return {
		baseUrl: server.url.toString().replace(/\/$/, ""),
		requests,
		stop: () => server.stop(true),
	};
}

function jsonEnvelope(
	data: unknown,
	requestId = "req_1234567890",
	status = 200,
) {
	return Response.json(
		{
			ok: true,
			data,
			error: null,
			meta: { requestId },
		},
		{ status },
	);
}

function errorEnvelope(
	status: number,
	code: string,
	message: string,
	retryable: boolean,
	requestId = "req_err_123",
) {
	return Response.json(
		{
			ok: false,
			data: null,
			error: { code, message, retryable },
			meta: { requestId },
		},
		{ status },
	);
}

afterEach(() => {
	while (servers.length > 0) {
		servers.pop()?.stop(true);
	}
});

describe("KeyzoriClient", () => {
	test("exposes KeyzoriClient as the sole runtime export, locks SDK_VERSION, and hides credentials", () => {
		expect(Object.keys(sdk)).toEqual(["KeyzoriClient"]);
		expect(SDK_VERSION).toBe(pkg.version);
		const client = new KeyzoriClient({
			baseUrl: "https://keyzori.example.com",
			apiKey: "kz_secret_api_key_value",
		});
		expect(Object.keys(client)).toEqual([]);
		expect(JSON.stringify(client)).toBe("{}");
		expect(Bun.inspect(client)).not.toContain("kz_secret_api_key_value");
	});

	test("rejects invalid constructor options without performing any network request", () => {
		const badApiKey = "kz_secret\r\nX-Injected: 1";
		const badKeys: unknown[] = [
			"",
			"   ",
			" leading",
			"trailing ",
			"has space",
			badApiKey,
			"key\nline",
			"key\0null",
			"key\tctrl",
			"non-ascii-\u00e9",
			null,
			123,
		];
		for (const apiKey of badKeys) {
			let thrown: unknown;
			try {
				new KeyzoriClient({
					baseUrl: "http://127.0.0.1:6284",
					apiKey: apiKey as string,
				});
			} catch (error) {
				thrown = error;
			}
			expect(thrown).toBeInstanceOf(Error);
			expect((thrown as Error).message).not.toContain(badApiKey);
		}

		const badUrls: unknown[] = [
			"",
			"   ",
			"/relative/path",
			"ftp://127.0.0.1:6284",
			"file:///etc/passwd",
			"https://user:pass@127.0.0.1:6284",
			"https://user@127.0.0.1:6284",
			"https://@127.0.0.1:6284",
			"https://127.0.0.1:6284?token=secret",
			"https://127.0.0.1:6284?",
			"https://127.0.0.1:6284#frag",
			"https://127.0.0.1:6284#",
			null,
			42,
		];
		for (const baseUrl of badUrls) {
			expect(
				() =>
					new KeyzoriClient({
						baseUrl: baseUrl as string,
						apiKey: "kz_valid_key",
					}),
			).toThrow();
		}

		expect(() => new KeyzoriClient(null as never)).toThrow();
	});

	test("preserves base path prefixes, sends exact headers and body, and strips extra decision fields", async () => {
		const fixture = startFixture(() =>
			jsonEnvelope({
				valid: true,
				code: "VALID",
				reason: "License is valid",
				evaluatedAt: "2026-12-04T07:00:00.000Z",
				license: {
					id: "11111111-1111-4111-8111-111111111111",
					enabled: true,
				},
			}),
		);

		for (const suffix of ["", "/", "/proxy/keyzori", "/proxy/keyzori/"]) {
			const client = new KeyzoriClient({
				baseUrl: `${fixture.baseUrl}${suffix}`,
				apiKey: "kz_backend_key",
			});
			const decision = await client.validate("lic_abc_123");
			expect(decision).toEqual({ valid: true, code: "VALID" });
			expect(Object.keys(decision)).toEqual(["valid", "code"]);
		}

		expect(fixture.requests).toHaveLength(4);
		for (const request of fixture.requests) {
			expect(request.clientVersion).toBe(pkg.version);
		}
		expect(fixture.requests[0]).toMatchObject({
			method: "POST",
			path: "/validate",
			authorization: "Bearer kz_backend_key",
			clientVersion: pkg.version,
			idempotencyKey: null,
			contentType: "application/json",
			body: { license: "lic_abc_123" },
		});
		expect(fixture.requests[1]?.path).toBe("/validate");
		expect(fixture.requests[2]?.path).toBe("/proxy/keyzori/validate");
		expect(fixture.requests[3]?.path).toBe("/proxy/keyzori/validate");
	});

	test("supports omitted, null, and UUID expectedGroupId and ignores untyped context.license", async () => {
		const fixture = startFixture(() =>
			jsonEnvelope({
				valid: true,
				code: "VALID",
				reason: "License is valid",
				evaluatedAt: "2026-12-04T07:00:00.000Z",
				license: null,
			}),
		);
		const client = new KeyzoriClient({
			baseUrl: fixture.baseUrl,
			apiKey: "kz_backend_key",
		});
		const groupId = "22222222-2222-4222-8222-222222222222";
		const userId = "33333333-3333-4333-8333-333333333333";

		await client.validate("lic_1");
		await client.validate("lic_2", { expectedGroupId: null });
		await client.validate("lic_3", {
			expectedGroupId: groupId,
			userId,
			hardwareId: "hw-1",
		});
		const untyped = {
			license: "lic_hijack",
			expectedGroupId: null,
			userId,
			extraField: "ignored",
		} as unknown as ValidationContext;
		await client.validate("lic_real", untyped);

		expect(fixture.requests[0]?.body).toEqual({ license: "lic_1" });
		expect(
			Object.hasOwn(fixture.requests[0]?.body as object, "expectedGroupId"),
		).toBe(false);
		expect(fixture.requests[1]?.body).toEqual({
			license: "lic_2",
			expectedGroupId: null,
		});
		expect(fixture.requests[2]?.body).toEqual({
			license: "lic_3",
			expectedGroupId: groupId,
			userId,
			hardwareId: "hw-1",
		});
		expect(fixture.requests[3]?.body).toEqual({
			license: "lic_real",
			expectedGroupId: null,
			userId,
		});
	});

	test("resolves normally on recognised licence denial such as LICENSE_EXPIRED", async () => {
		const fixture = startFixture(() =>
			jsonEnvelope({
				valid: false,
				code: "LICENSE_EXPIRED",
				reason: "License has expired",
				evaluatedAt: "2026-12-04T07:00:00.000Z",
				license: null,
			}),
		);
		const client = new KeyzoriClient({
			baseUrl: fixture.baseUrl,
			apiKey: "kz_backend_key",
		});

		const decision = await client.validate("lic_expired");
		expect(decision).toEqual({ valid: false, code: "LICENSE_EXPIRED" });
		expect(Object.keys(decision)).toEqual(["valid", "code"]);
	});

	test("rejects stale or malformed response envelopes and shapes", async () => {
		const payloads: Response[] = [
			new Response("not json", { status: 200 }),
			Response.json({ ok: true, data: null, error: null, meta: {} }),
			Response.json({
				ok: false,
				data: null,
				error: { code: "INTERNAL_ERROR", message: "boom", retryable: false },
				meta: { requestId: "req_1" },
			}),
			jsonEnvelope({
				valid: true,
				code: "UNRECOGNIZED_CODE",
				reason: "x",
				evaluatedAt: "2026-12-04T07:00:00.000Z",
				license: null,
			}),
			jsonEnvelope({
				valid: true,
				code: "LICENSE_EXPIRED",
				reason: "mismatch",
				evaluatedAt: "2026-12-04T07:00:00.000Z",
				license: null,
			}),
			jsonEnvelope({
				valid: true,
				code: "VALID",
			}),
		];

		let idx = 0;
		const fixture = startFixture(() => payloads[idx++] ?? jsonEnvelope(null));
		const client = new KeyzoriClient({
			baseUrl: fixture.baseUrl,
			apiKey: "kz_backend_key",
		});

		for (let i = 0; i < payloads.length; i++) {
			await expect(client.validate("lic_test")).rejects.toMatchObject({
				code: "INVALID_RESPONSE",
				status: 200,
			});
		}
	});

	test("maps HTTP 401, 403, 429, 503 and non-envelope errors without leaking secrets or upstream text", async () => {
		const secretKey = "kz_super_secret_token";
		const secretLicence = "lic_super_secret_value";
		const rawUpstreamSecret = "INTERNAL_DB_HOST=10.0.0.5";

		const responses = [
			errorEnvelope(
				401,
				"UNAUTHORIZED",
				`bad token ${secretKey}`,
				false,
				"req_401",
			),
			errorEnvelope(
				403,
				"FORBIDDEN",
				`denied ${rawUpstreamSecret}`,
				false,
				"req_403",
			),
			errorEnvelope(429, "RATE_LIMITED", "slow down", true, "req_429"),
			errorEnvelope(503, "SERVICE_UNAVAILABLE", "pg down", true, "req_503"),
			new Response(`<html>${rawUpstreamSecret}</html>`, { status: 502 }),
		];
		let idx = 0;
		const fixture = startFixture(() => responses[idx++]!);
		const client = new KeyzoriClient({
			baseUrl: fixture.baseUrl,
			apiKey: secretKey,
		});

		const expected = [
			{
				status: 401,
				code: "UNAUTHORIZED",
				retryable: false,
				requestId: "req_401",
			},
			{
				status: 403,
				code: "FORBIDDEN",
				retryable: false,
				requestId: "req_403",
			},
			{
				status: 429,
				code: "RATE_LIMITED",
				retryable: true,
				requestId: "req_429",
			},
			{
				status: 503,
				code: "SERVICE_UNAVAILABLE",
				retryable: true,
				requestId: "req_503",
			},
			{
				status: 502,
				code: "HTTP_ERROR",
				retryable: false,
				requestId: null,
			},
		];

		for (const item of expected) {
			let caught: unknown;
			try {
				await client.validate(secretLicence);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			const err = caught as Error & {
				code: string;
				status: number | null;
				retryable: boolean;
				requestId: string | null;
			};
			expect(err).toMatchObject(item);
			expect(err.message).not.toContain(secretKey);
			expect(err.message).not.toContain(secretLicence);
			expect(err.message).not.toContain(rawUpstreamSecret);
			expect(err.message).not.toContain("Bearer");
		}
	});

	test("maps HTTP 400 CLIENT_VERSION_REQUIRED and 426 CLIENT_VERSION_UNSUPPORTED to non-retryable errors", async () => {
		const responses = [
			errorEnvelope(
				400,
				"CLIENT_VERSION_REQUIRED",
				"X-Keyzori-Client-Version header is required",
				false,
				"req_400_ver",
			),
			errorEnvelope(
				426,
				"CLIENT_VERSION_UNSUPPORTED",
				"Client version is not supported by this server",
				false,
				"req_426_ver",
			),
		];
		let idx = 0;
		const fixture = startFixture(() => responses[idx++]!);
		const client = new KeyzoriClient({
			baseUrl: fixture.baseUrl,
			apiKey: "kz_backend_key",
		});

		await expect(client.validate("lic_test")).rejects.toMatchObject({
			code: "CLIENT_VERSION_REQUIRED",
			status: 400,
			retryable: false,
			requestId: "req_400_ver",
		});

		await expect(client.validate("lic_test")).rejects.toMatchObject({
			code: "CLIENT_VERSION_UNSUPPORTED",
			status: 426,
			retryable: false,
			requestId: "req_426_ver",
		});

		for (const request of fixture.requests) {
			expect(request.clientVersion).toBe(pkg.version);
		}
	});

	test("refuses redirects without following them", async () => {
		let followed = false;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				if (new URL(req.url).pathname === "/redirected") {
					followed = true;
					return jsonEnvelope({});
				}
				return new Response(null, {
					status: 302,
					headers: { Location: "/redirected" },
				});
			},
		});
		servers.push(server);

		const client = new KeyzoriClient({
			baseUrl: server.url.toString().replace(/\/$/, ""),
			apiKey: "kz_backend_key",
		});

		await expect(client.validate("lic_test")).rejects.toMatchObject({
			code: "REDIRECT_REFUSED",
			status: null,
			retryable: false,
		});
		expect(followed).toBe(false);
	});

	test("throws TIMEOUT after 5 seconds and issues only a single request", async () => {
		const timers: ReturnType<typeof setTimeout>[] = [];
		let attempts = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				attempts++;
				return new Promise<Response>((resolve) => {
					const timer = setTimeout(() => {
						resolve(
							jsonEnvelope({
								valid: true,
								code: "VALID",
								reason: "late",
								evaluatedAt: "2026-12-04T07:00:00.000Z",
								license: null,
							}),
						);
					}, 6500);
					timers.push(timer);
					req.signal.addEventListener("abort", () => clearTimeout(timer), {
						once: true,
					});
				});
			},
		});
		servers.push(server);

		const client = new KeyzoriClient({
			baseUrl: server.url.toString().replace(/\/$/, ""),
			apiKey: "kz_backend_key",
		});

		try {
			await expect(
				client.consume({
					licenseId: "11111111-1111-4111-8111-111111111111",
					usage: { exports: "1" },
					idempotencyKey: "job-timeout-1",
				}),
			).rejects.toMatchObject({
				code: "TIMEOUT",
				status: null,
			});
			expect(attempts).toBe(1);
		} finally {
			for (const timer of timers) clearTimeout(timer);
		}
	}, 10000);

	test("consume sends Idempotency-Key header, preserves decimal strings, handles replay and conflict", async () => {
		const licenseId = "11111111-1111-4111-8111-111111111111";
		const receiptId = "44444444-4444-4444-8444-444444444444";
		const counterId = "55555555-5555-4555-8555-555555555555";
		const entryBase = {
			counterId,
			definitionRevision: 1,
			resetGeneration: 0,
			periodId: "lifetime",
			periodStartedAt: null,
			periodEndsAt: null,
			name: "exports",
			delta: "1.250000",
			before: "0.000000",
			after: "1.250000",
			limit: "100.000000",
		};

		let call = 0;
		const fixture = startFixture((_req, captured) => {
			call++;
			if (call === 1) {
				return jsonEnvelope({
					id: receiptId,
					licenseId,
					consumedAt: "2026-12-04T07:00:00.000Z",
					replayed: false,
					entries: [entryBase],
				});
			}
			if (call === 2) {
				return jsonEnvelope({
					id: receiptId,
					licenseId,
					consumedAt: "2026-12-04T07:00:00.000Z",
					replayed: true,
					entries: [entryBase],
				});
			}
			expect(captured.idempotencyKey).toBe("job-1");
			return errorEnvelope(
				409,
				"IDEMPOTENCY_KEY_REUSED",
				"Idempotency key was used for a different request",
				false,
				"req_conflict",
			);
		});

		const client = new KeyzoriClient({
			baseUrl: `${fixture.baseUrl}/api`,
			apiKey: "kz_usage_key",
		});

		const first = await client.consume({
			licenseId,
			usage: { exports: "1.250000" },
			idempotencyKey: "job-1",
		});
		const replay = await client.consume({
			licenseId,
			usage: { exports: "1.250000" },
			idempotencyKey: "job-1",
		});

		expect(first.id).toBe(receiptId);
		expect(first.replayed).toBe(false);
		expect(first.entries[0]?.delta).toBe("1.250000");
		expect(first.entries[0]?.after).toBe("1.250000");
		expect(replay).toMatchObject({ id: first.id, replayed: true });

		expect(fixture.requests[0]).toMatchObject({
			method: "POST",
			path: "/api/licenses/consume",
			authorization: "Bearer kz_usage_key",
			clientVersion: pkg.version,
			idempotencyKey: "job-1",
			body: {
				licenseId,
				usage: { exports: "1.250000" },
			},
		});
		for (const request of fixture.requests) {
			expect(request.clientVersion).toBe(pkg.version);
		}
		expect(
			Object.hasOwn(fixture.requests[0]?.body as object, "idempotencyKey"),
		).toBe(false);

		await expect(
			client.consume({
				licenseId,
				usage: { exports: "2" },
				idempotencyKey: "job-1",
			}),
		).rejects.toMatchObject({
			code: "IDEMPOTENCY_KEY_REUSED",
			status: 409,
			retryable: false,
			requestId: "req_conflict",
		});
	});

	test("consume rejects missing idempotencyKey locally and never retries on a dropped connection", async () => {
		let attempts = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				attempts++;
				return new Response("not-json-truncated", { status: 503 });
			},
		});
		servers.push(server);

		const client = new KeyzoriClient({
			baseUrl: server.url.toString().replace(/\/$/, ""),
			apiKey: "kz_usage_key",
		});

		await expect(
			client.consume({
				licenseId: "11111111-1111-4111-8111-111111111111",
				usage: { exports: "1" },
				idempotencyKey: "",
			}),
		).rejects.toMatchObject({ code: "INVALID_CONFIGURATION" });
		expect(attempts).toBe(0);

		await expect(
			client.consume({
				licenseId: "11111111-1111-4111-8111-111111111111",
				usage: { exports: "1" },
				idempotencyKey: "job-lost-1",
			}),
		).rejects.toMatchObject({
			code: "HTTP_ERROR",
			status: 503,
			retryable: true,
		});
		expect(attempts).toBe(1);
	});

	test("throws NETWORK_ERROR on unreachable server and INVALID_INPUT on bad arguments", async () => {
		const unused = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response("ok"),
		});
		const closedBaseUrl = unused.url.toString().replace(/\/$/, "");
		unused.stop(true);

		const client = new KeyzoriClient({
			baseUrl: closedBaseUrl,
			apiKey: "kz_usage_key",
		});

		await expect(client.validate("")).rejects.toMatchObject({
			code: "INVALID_INPUT",
			status: null,
		});
		await expect(
			client.consume({
				licenseId: "11111111-1111-4111-8111-111111111111",
				usage: { exports: 1 as unknown as string },
				idempotencyKey: "job-bad-usage",
			}),
		).rejects.toMatchObject({
			code: "INVALID_INPUT",
			status: null,
		});

		await expect(client.validate("lic_test")).rejects.toMatchObject({
			code: "NETWORK_ERROR",
			status: null,
			retryable: true,
		});
	});
});
