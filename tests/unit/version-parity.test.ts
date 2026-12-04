import { describe, expect, test } from "bun:test";
import {
	extractOpenApiInfoVersion,
	formatVersionModule,
	parseSdkVersionSource,
	sha256Hex,
	validateOfflineVersionParity,
	validateSourceManifest,
	verifyPublishedServerRelease,
} from "../../scripts/sync-openapi";
import {
	resolveLatestPublishedServerTag,
	verifyServerParity,
} from "../../scripts/verify-server-parity";

function makeOpenApiBytes(version: string): Uint8Array {
	return new TextEncoder().encode(
		JSON.stringify({
			openapi: "3.1.0",
			info: { title: "Keyzori API", version },
			paths: {},
		}),
	);
}

function createMockFetch(config: {
	releases: Array<{ tag_name: string; draft: boolean }>;
	sumsByTag?: Record<string, string>;
}): typeof fetch {
	return (async (input: string | URL | Request) => {
		const url =
			typeof input === "string"
				? input
				: input instanceof URL
					? input.toString()
					: input.url;

		if (url.includes("/repos/keyzori/Keyzori/releases/tags/")) {
			const tag = decodeURIComponent(url.split("/releases/tags/")[1] ?? "");
			const match = config.releases.find((release) => release.tag_name === tag);
			if (!match) {
				return new Response(JSON.stringify({ message: "Not Found" }), {
					status: 404,
				});
			}
			return Response.json(match);
		}

		if (url.includes("/repos/keyzori/Keyzori/releases?")) {
			return Response.json(config.releases);
		}

		const sumsMatch = /\/releases\/download\/([^/]+)\/SHA256SUMS$/.exec(url);
		if (sumsMatch?.[1]) {
			const tag = decodeURIComponent(sumsMatch[1]);
			const text = config.sumsByTag?.[tag];
			if (text === undefined) {
				return new Response("Not Found", { status: 404 });
			}
			return new Response(text, { status: 200 });
		}

		return new Response("Unexpected URL", { status: 500 });
	}) as typeof fetch;
}

describe("Lockstep server version parity", () => {
	test("enforces offline parity between package.json, src/version.ts, source.json, and openapi.json", () => {
		const specBytes = makeOpenApiBytes("3.0.0-beta.4");
		const digest = sha256Hex(specBytes);

		expect(parseSdkVersionSource(formatVersionModule("3.0.0-beta.4"))).toBe(
			"3.0.0-beta.4",
		);
		expect(extractOpenApiInfoVersion(specBytes)).toBe("3.0.0-beta.4");
		expect(
			validateOfflineVersionParity({
				packageVersion: "3.0.0-beta.4",
				sdkVersion: "3.0.0-beta.4",
				sourceTag: "v3.0.0-beta.4",
				openapiInfoVersion: "3.0.0-beta.4",
			}),
		).toBe("3.0.0-beta.4");

		expect(() =>
			validateOfflineVersionParity({
				packageVersion: "3.0.0-beta.4",
				sdkVersion: "3.0.0-beta.3",
				sourceTag: "v3.0.0-beta.4",
				openapiInfoVersion: "3.0.0-beta.4",
			}),
		).toThrow(/SDK_VERSION/);

		expect(() =>
			validateOfflineVersionParity({
				packageVersion: "3.0.0-beta.5",
				sdkVersion: "3.0.0-beta.5",
				sourceTag: "v3.0.0-beta.4",
				openapiInfoVersion: "3.0.0-beta.4",
			}),
		).toThrow(/Lockstep version mismatch/);

		expect(() =>
			validateOfflineVersionParity({
				packageVersion: "3.0.0-beta.4",
				sdkVersion: "3.0.0-beta.4",
				sourceTag: "v3.0.0-beta.4",
				openapiInfoVersion: "3.0.0-beta.3",
			}),
		).toThrow(/Lockstep version mismatch/);

		expect(() =>
			validateSourceManifest({ source: "local", sha256: digest }, digest),
		).toThrow(/Refusing local OpenAPI source/);

		expect(() =>
			validateSourceManifest(
				{
					repository: "keyzori/Keyzori",
					tag: "v3.0.0-beta.4",
					sha256: digest,
					bootstrap: true,
				},
				digest,
			),
		).toThrow(/Refusing bootstrap OpenAPI source/);
	});

	test("passes when SDK matches the latest published server release and SHA256SUMS", async () => {
		const specBytes = makeOpenApiBytes("3.0.0-beta.4");
		const digest = sha256Hex(specBytes);
		const mockFetch = createMockFetch({
			releases: [
				{ tag_name: "v3.0.0-beta.3", draft: false },
				{ tag_name: "v3.0.0-beta.4", draft: false },
				{ tag_name: "v3.0.0-beta.5", draft: true },
			],
			sumsByTag: {
				"v3.0.0-beta.4": `${"a".repeat(64)}  LICENSE\n${digest}  openapi.json\n`,
			},
		});

		const latest = await resolveLatestPublishedServerTag({
			fetchFn: mockFetch,
		});
		expect(latest.latestTag).toBe("v3.0.0-beta.4");

		const verified = await verifyServerParity({
			sdkVersion: "3.0.0-beta.4",
			sourceManifest: {
				repository: "keyzori/Keyzori",
				tag: "v3.0.0-beta.4",
				sha256: digest,
			},
			openapiBytes: specBytes,
			releaseTag: "v3.0.0-beta.4",
			fetchFn: mockFetch,
		});
		expect(verified).toEqual({
			tag: "v3.0.0-beta.4",
			version: "3.0.0-beta.4",
			sha256: digest,
		});
	});

	test("blocks SDK ahead of server or targeting a draft-only server release", async () => {
		const specBytes = makeOpenApiBytes("3.0.0-beta.5");
		const digest = sha256Hex(specBytes);
		const mockFetch = createMockFetch({
			releases: [
				{ tag_name: "v3.0.0-beta.4", draft: false },
				{ tag_name: "v3.0.0-beta.5", draft: true },
			],
			sumsByTag: {
				"v3.0.0-beta.5": `${digest}  openapi.json\n`,
			},
		});

		await expect(
			verifyServerParity({
				sdkVersion: "3.0.0-beta.5",
				sourceManifest: {
					repository: "keyzori/Keyzori",
					tag: "v3.0.0-beta.5",
					sha256: digest,
				},
				openapiBytes: specBytes,
				fetchFn: mockFetch,
			}),
		).rejects.toThrow(
			/has no published \(non-draft\) release v3\.0\.0-beta\.5/,
		);

		await expect(
			verifyPublishedServerRelease({
				tag: "v3.0.0-beta.5",
				fetchFn: mockFetch,
			}),
		).rejects.toThrow(/Refusing draft server release/);
	});

	test("blocks SDK staying behind after server publishes a newer release", async () => {
		const specBytes = makeOpenApiBytes("3.0.0-beta.4");
		const digest = sha256Hex(specBytes);
		const mockFetch = createMockFetch({
			releases: [
				{ tag_name: "v3.0.0-beta.4", draft: false },
				{ tag_name: "v3.0.0-beta.5", draft: false },
			],
			sumsByTag: {
				"v3.0.0-beta.4": `${digest}  openapi.json\n`,
			},
		});

		await expect(
			verifyServerParity({
				sdkVersion: "3.0.0-beta.4",
				sourceManifest: {
					repository: "keyzori/Keyzori",
					tag: "v3.0.0-beta.4",
					sha256: digest,
				},
				openapiBytes: specBytes,
				fetchFn: mockFetch,
			}),
		).rejects.toThrow(
			/SDK version v3\.0\.0-beta\.4 does not match latest published keyzori\/Keyzori release v3\.0\.0-beta\.5/,
		);
	});

	test("blocks mismatched server SHA256SUMS digest and mismatched RELEASE_TAG", async () => {
		const specBytes = makeOpenApiBytes("3.0.0-beta.4");
		const digest = sha256Hex(specBytes);
		const mockFetch = createMockFetch({
			releases: [{ tag_name: "v3.0.0-beta.4", draft: false }],
			sumsByTag: {
				"v3.0.0-beta.4": `${"0".repeat(64)}  openapi.json\n`,
			},
		});

		await expect(
			verifyServerParity({
				sdkVersion: "3.0.0-beta.4",
				sourceManifest: {
					repository: "keyzori/Keyzori",
					tag: "v3.0.0-beta.4",
					sha256: digest,
				},
				openapiBytes: specBytes,
				fetchFn: mockFetch,
			}),
		).rejects.toThrow(/SHA-256 mismatch/);

		await expect(
			verifyServerParity({
				sdkVersion: "3.0.0-beta.4",
				sourceManifest: {
					repository: "keyzori/Keyzori",
					tag: "v3.0.0-beta.4",
					sha256: digest,
				},
				openapiBytes: specBytes,
				releaseTag: "v3.0.0-beta.5",
				fetchFn: mockFetch,
			}),
		).rejects.toThrow(/RELEASE_TAG v3\.0\.0-beta\.5 does not match/);
	});
});
