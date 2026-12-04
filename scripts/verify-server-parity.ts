import assert from "node:assert/strict";
import { resolve } from "node:path";
import { compareSemver } from "../.github/scripts/release-npm";
import { v3SemverPattern } from "../.github/scripts/release-version";
import {
	extractOpenApiInfoVersion,
	parseSdkVersionSource,
	serverRepository,
	sha256Hex,
	v3TagPattern,
	validateOfflineVersionParity,
	validateSourceManifest,
	verifyOpenApiSha256,
} from "./sync-openapi";

const scriptDir = resolve(import.meta.dir);
const root = resolve(scriptDir, "..");

type GitHubReleaseSummary = {
	tag_name: string;
	draft: boolean;
};

function asObject(value: unknown, label: string): Record<string, unknown> {
	assert.ok(
		value !== null && typeof value === "object" && !Array.isArray(value),
		`Invalid ${label}`,
	);
	return Object.fromEntries(Object.entries(value));
}

function parseLinkNext(header: string | null): string | null {
	if (!header) return null;
	for (const part of header.split(",")) {
		const match = /<([^>]+)>;\s*rel="next"/.exec(part.trim());
		if (match?.[1]) return match[1];
	}
	return null;
}

export async function resolveLatestPublishedServerTag(
	options: {
		fetchFn?: typeof fetch;
		githubToken?: string;
		apiUrl?: string;
	} = {},
): Promise<{
	latestTag: string;
	latestVersion: string;
	publishedTags: Set<string>;
}> {
	const fetchImpl = options.fetchFn ?? fetch;
	const apiUrl = (options.apiUrl ?? "https://api.github.com").replace(
		/\/$/,
		"",
	);
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"User-Agent": "keyzori-sdk-parity",
	};
	if (options.githubToken) {
		headers.Authorization = `Bearer ${options.githubToken}`;
	}

	const published: Array<{ tag: string; version: string }> = [];
	const publishedTags = new Set<string>();
	let nextUrl: string | null =
		`${apiUrl}/repos/${serverRepository}/releases?per_page=100`;

	while (nextUrl) {
		const response: Response = await fetchImpl(nextUrl, { headers });
		assert.ok(
			response.ok,
			`Failed to list ${serverRepository} releases (HTTP ${response.status})`,
		);
		const body: unknown = await response.json();
		assert.ok(Array.isArray(body), "Expected GitHub releases array");
		for (const raw of body) {
			const record = asObject(raw, "GitHub release") as GitHubReleaseSummary;
			if (record.draft !== false || typeof record.tag_name !== "string") {
				continue;
			}
			const match = v3TagPattern.exec(record.tag_name);
			if (!match?.[1]) continue;
			published.push({ tag: record.tag_name, version: match[1] });
			publishedTags.add(record.tag_name);
		}
		nextUrl = parseLinkNext(response.headers.get("link"));
	}

	assert.ok(
		published.length > 0,
		`No published v3 releases found on ${serverRepository}`,
	);
	published.sort((a, b) => compareSemver(a.version, b.version));
	const latest = published[published.length - 1]!;
	return {
		latestTag: latest.tag,
		latestVersion: latest.version,
		publishedTags,
	};
}

export async function verifyServerParity(input: {
	sdkVersion: string;
	runtimeVersion?: string;
	sourceManifest: unknown;
	openapiBytes: Uint8Array;
	releaseTag?: string;
	fetchFn?: typeof fetch;
	githubToken?: string;
	apiUrl?: string;
	downloadBaseUrl?: string;
}): Promise<{
	tag: string;
	version: string;
	sha256: string;
}> {
	assert.match(
		input.sdkVersion,
		v3SemverPattern,
		`Invalid SDK v3 version: ${input.sdkVersion}`,
	);

	const actualSha256 = sha256Hex(input.openapiBytes);
	const manifest = validateSourceManifest(input.sourceManifest, actualSha256);
	const openapiInfoVersion = extractOpenApiInfoVersion(input.openapiBytes);
	validateOfflineVersionParity({
		packageVersion: input.sdkVersion,
		sdkVersion: input.runtimeVersion ?? input.sdkVersion,
		sourceTag: manifest.tag,
		openapiInfoVersion,
	});

	const expectedTag = `v${input.sdkVersion}`;
	const { latestTag, publishedTags } = await resolveLatestPublishedServerTag({
		fetchFn: input.fetchFn,
		githubToken: input.githubToken,
		apiUrl: input.apiUrl,
	});

	assert.ok(
		publishedTags.has(expectedTag),
		`Lockstep parity violation: ${serverRepository} has no published (non-draft) release ${expectedTag} (latest published server release is ${latestTag})`,
	);
	assert.equal(
		expectedTag,
		latestTag,
		`Lockstep parity violation: SDK version ${expectedTag} does not match latest published ${serverRepository} release ${latestTag}`,
	);

	if (input.releaseTag !== undefined && input.releaseTag.length > 0) {
		assert.equal(
			input.releaseTag,
			expectedTag,
			`Lockstep parity violation: RELEASE_TAG ${input.releaseTag} does not match SDK version ${expectedTag}`,
		);
		assert.equal(
			input.releaseTag,
			latestTag,
			`Lockstep parity violation: RELEASE_TAG ${input.releaseTag} does not match latest published ${serverRepository} release ${latestTag}`,
		);
	}

	const fetchImpl = input.fetchFn ?? fetch;
	const downloadBase = (input.downloadBaseUrl ?? "https://github.com").replace(
		/\/$/,
		"",
	);
	const sumsRes = await fetchImpl(
		`${downloadBase}/${serverRepository}/releases/download/${encodeURIComponent(expectedTag)}/SHA256SUMS`,
		{ headers: { "User-Agent": "keyzori-sdk-parity" } },
	);
	assert.ok(
		sumsRes.ok,
		`Failed to download SHA256SUMS for ${serverRepository}@${expectedTag} (HTTP ${sumsRes.status})`,
	);
	const sumsText = await sumsRes.text();
	const verifiedSha = verifyOpenApiSha256(input.openapiBytes, sumsText);
	assert.equal(
		verifiedSha,
		manifest.sha256,
		`openapi/source.json sha256 (${manifest.sha256}) does not match published ${serverRepository}@${expectedTag} SHA256SUMS (${verifiedSha})`,
	);

	return {
		tag: expectedTag,
		version: input.sdkVersion,
		sha256: verifiedSha,
	};
}

async function main(): Promise<void> {
	const args = Bun.argv.slice(2);
	const githubToken = Bun.env.GH_TOKEN || Bun.env.GITHUB_TOKEN;
	const apiUrl = Bun.env.GITHUB_API_URL;

	if (args.length === 1 && args[0] === "--print-latest-tag") {
		const { latestTag } = await resolveLatestPublishedServerTag({
			githubToken,
			apiUrl,
		});
		console.log(latestTag);
		return;
	}

	assert.equal(
		args.length,
		0,
		"Usage: bun scripts/verify-server-parity.ts [--print-latest-tag]",
	);

	const pkg = (await Bun.file(resolve(root, "package.json")).json()) as {
		version?: unknown;
	};
	assert.ok(
		typeof pkg.version === "string",
		"Missing string version in package.json",
	);
	const runtimeVersion = parseSdkVersionSource(
		await Bun.file(resolve(root, "src/version.ts")).text(),
	);
	const sourceManifest: unknown = await Bun.file(
		resolve(root, "openapi/source.json"),
	).json();
	const openapiBytes = await Bun.file(
		resolve(root, "openapi/openapi.json"),
	).bytes();

	const result = await verifyServerParity({
		sdkVersion: pkg.version,
		runtimeVersion,
		sourceManifest,
		openapiBytes,
		releaseTag: Bun.env.RELEASE_TAG,
		githubToken,
		apiUrl,
	});

	console.log(
		`Verified strict lockstep parity with ${serverRepository}@${result.tag} (${result.sha256})`,
	);
}

if (import.meta.main) await main();
