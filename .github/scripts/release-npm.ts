import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	expectedReleaseAssets,
	sdkTarballAssetName,
	sha512Sri,
	verifyAssetChecksums,
} from "./release-assets";
import {
	assertReleaseTagMatchesManifest,
	readPackedPackageJson,
	sdkPackageName,
	v3SemverPattern,
	v3TagPattern,
} from "./release-version";

export const recoveryDistTag = "recovery";
const semverPartsPattern = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

export type RegistryVersionResult =
	| {
			status: "found";
			name: string;
			version: string;
			integrity: string | undefined;
	  }
	| { status: "not_found" };

export type RegistryClient = {
	getVersion: (pkg: string, version: string) => Promise<RegistryVersionResult>;
	getDistTags: (pkg: string) => Promise<Record<string, string>>;
	publishTarball: (args: {
		tarballPath: string;
		distTag: string;
	}) => Promise<void>;
};

export type PublishResult = {
	outcome:
		"already_published" | "published" | "recovered_after_ambiguous_upload";
	integrity: string;
	distTag: string | null;
	recoveredBehindChannel: boolean;
};

function asObject(value: unknown, label: string): Record<string, unknown> {
	assert.ok(
		value && typeof value === "object" && !Array.isArray(value),
		`Invalid ${label}`,
	);
	return Object.fromEntries(Object.entries(value));
}

function parseSemver(version: string) {
	const clean = version.split("+")[0] ?? version;
	const match = semverPartsPattern.exec(clean);
	assert.ok(match, `Invalid semver: ${version}`);
	return {
		major: Number(match[1]),
		minor: Number(match[2]),
		patch: Number(match[3]),
		prerelease: match[4] ? match[4].split(".") : [],
	};
}

function comparePrereleaseIdentifier(a: string, b: string): number {
	const aNum = /^\d+$/.test(a);
	const bNum = /^\d+$/.test(b);
	if (aNum && bNum) return Number(a) - Number(b);
	if (aNum) return -1;
	if (bNum) return 1;
	return a < b ? -1 : a > b ? 1 : 0;
}

/** SemVer 2.0.0 precedence comparison supporting numeric and prerelease fields. */
export function compareSemver(a: string, b: string): number {
	const pa = parseSemver(a);
	const pb = parseSemver(b);
	if (pa.major !== pb.major) return pa.major - pb.major;
	if (pa.minor !== pb.minor) return pa.minor - pb.minor;
	if (pa.patch !== pb.patch) return pa.patch - pb.patch;

	const aPre = pa.prerelease;
	const bPre = pb.prerelease;
	if (aPre.length === 0 && bPre.length === 0) return 0;
	if (aPre.length === 0) return 1;
	if (bPre.length === 0) return -1;

	const limit = Math.min(aPre.length, bPre.length);
	for (let i = 0; i < limit; i++) {
		const diff = comparePrereleaseIdentifier(aPre[i] ?? "", bPre[i] ?? "");
		if (diff !== 0) return diff;
	}
	return aPre.length - bPre.length;
}

/**
 * Beta prereleases target `beta`, stable releases target `latest`.
 * If that channel already points to a newer version, publish under `recovery`
 * so recovering an older release never downgrades the active channel.
 */
export function selectDistTag(
	version: string,
	distTags: Record<string, string>,
): { distTag: string; normalTag: string; recoveredBehindChannel: boolean } {
	assert.match(version, v3SemverPattern, `Invalid v3 semver: ${version}`);
	const parsed = parseSemver(version);
	let normalTag = "latest";
	if (parsed.prerelease.length > 0) {
		const head = parsed.prerelease[0] ?? "";
		normalTag = head === "beta" ? "beta" : head;
		assert.match(
			normalTag,
			/^[a-z][a-z0-9-]*$/,
			`Unsupported prerelease channel for version ${version}`,
		);
	}

	const currentChannelVersion = distTags[normalTag];
	if (
		typeof currentChannelVersion === "string" &&
		semverPartsPattern.test(currentChannelVersion) &&
		compareSemver(currentChannelVersion, version) > 0
	) {
		return {
			distTag: recoveryDistTag,
			normalTag,
			recoveredBehindChannel: true,
		};
	}

	return {
		distTag: normalTag,
		normalTag,
		recoveredBehindChannel: false,
	};
}

/**
 * Idempotent, fail-closed npm publication state machine.
 * Distinguishes 404 from network/registry errors, verifies SHA-512 SRI,
 * and re-reads version metadata after an ambiguous upload failure.
 */
export async function publishPackageToRegistry(input: {
	pkg: string;
	version: string;
	tarballPath: string;
	expectedSri: string;
	client: RegistryClient;
	retryDelaysMs?: readonly number[];
}): Promise<PublishResult> {
	const existing = await input.client.getVersion(input.pkg, input.version);
	if (existing.status === "found") {
		if (existing.integrity === input.expectedSri) {
			return {
				outcome: "already_published",
				integrity: existing.integrity,
				distTag: null,
				recoveredBehindChannel: false,
			};
		}
		throw new Error(
			`Conflicting npm integrity for ${input.pkg}@${input.version}: expected ${input.expectedSri}, registry has ${existing.integrity ?? "none"}`,
		);
	}

	const distTags = await input.client.getDistTags(input.pkg);
	const { distTag, recoveredBehindChannel } = selectDistTag(
		input.version,
		distTags,
	);

	try {
		await input.client.publishTarball({
			tarballPath: input.tarballPath,
			distTag,
		});
	} catch (publishError) {
		const afterAmbiguous = await input.client.getVersion(
			input.pkg,
			input.version,
		);
		if (afterAmbiguous.status === "found") {
			if (afterAmbiguous.integrity === input.expectedSri) {
				return {
					outcome: "recovered_after_ambiguous_upload",
					integrity: afterAmbiguous.integrity,
					distTag,
					recoveredBehindChannel,
				};
			}
			throw new Error(
				`Conflicting npm integrity after ambiguous upload for ${input.pkg}@${input.version}: expected ${input.expectedSri}, registry has ${afterAmbiguous.integrity ?? "none"}`,
				{ cause: publishError },
			);
		}
		throw publishError;
	}

	const delays = input.retryDelaysMs ?? [0, 2000, 5000];
	let verified: RegistryVersionResult = { status: "not_found" };
	for (const delay of delays) {
		if (delay > 0) await Bun.sleep(delay);
		verified = await input.client.getVersion(input.pkg, input.version);
		if (verified.status === "found") break;
	}

	assert.equal(
		verified.status,
		"found",
		`Published ${input.pkg}@${input.version} could not be confirmed in registry`,
	);
	assert.equal(
		verified.integrity,
		input.expectedSri,
		`Published ${input.pkg}@${input.version} integrity mismatch: expected ${input.expectedSri}, registry has ${verified.integrity ?? "none"}`,
	);

	return {
		outcome: "published",
		integrity: input.expectedSri,
		distTag,
		recoveredBehindChannel,
	};
}

export type ReleaseVerificationApi = {
	getReleaseById: (releaseId: number) => Promise<Record<string, unknown>>;
	getReleaseByTag: (tag: string) => Promise<Record<string, unknown>>;
	getTagCommitSha: (tag: string) => Promise<string>;
	getMainRefSha: () => Promise<string>;
	isAncestorOfMain: (sha: string, mainSha: string) => Promise<boolean>;
	hasSuccessfulMainPushRun: (
		workflowId: string,
		sha: string,
	) => Promise<boolean>;
	getJsonContent: (path: string, ref: string) => Promise<unknown>;
	listReleaseAssets: (
		releaseId: number,
	) => Promise<
		Array<{ id: number; name: string; state: string; size: number }>
	>;
	downloadAsset: (assetId: number) => Promise<Uint8Array>;
};

export async function verifyPublishedRelease(input: {
	mode: "release" | "recover";
	tag: string;
	expectedReleaseId?: number;
	expectedSha?: string;
	api: ReleaseVerificationApi;
}): Promise<{
	releaseId: number;
	releaseUrl: string;
	tag: string;
	version: string;
	sha: string;
	tarballName: string;
	tarballBytes: Uint8Array;
	expectedSri: string;
}> {
	assert.match(input.tag, v3TagPattern, `Invalid v3 release tag: ${input.tag}`);

	if (input.mode === "release") {
		assert.ok(input.expectedReleaseId, "Missing RELEASE_ID");
	}
	const release =
		input.mode === "release" && input.expectedReleaseId
			? await input.api.getReleaseById(input.expectedReleaseId)
			: await input.api.getReleaseByTag(input.tag);

	const releaseId = Number(release.id);
	assert.ok(
		Number.isSafeInteger(releaseId) && releaseId > 0,
		"Invalid GitHub release ID",
	);
	if (input.expectedReleaseId !== undefined) {
		assert.equal(
			releaseId,
			input.expectedReleaseId,
			"GitHub release ID mismatch",
		);
	}
	assert.equal(
		release.tag_name,
		input.tag,
		`Release tag mismatch: expected ${input.tag}`,
	);
	assert.equal(
		release.draft,
		false,
		"Refusing npm publication because GitHub release is still a draft",
	);
	const releaseUrl = String(release.html_url ?? "");
	assert.ok(releaseUrl.startsWith("https://"), "Missing GitHub release URL");

	const sha = await input.api.getTagCommitSha(input.tag);
	assert.match(sha, /^[a-f0-9]{40}$/, "Invalid tag commit SHA");
	if (input.expectedSha !== undefined) {
		assert.equal(
			sha,
			input.expectedSha,
			`Tag commit SHA mismatch: expected ${input.expectedSha}, got ${sha}`,
		);
	}

	const mainSha = await input.api.getMainRefSha();
	const onMain = await input.api.isAncestorOfMain(sha, mainSha);
	assert.ok(onMain, "Release revision is not an ancestor of main");

	for (const workflowId of ["ci.yml", "codeql.yml"]) {
		const passed = await input.api.hasSuccessfulMainPushRun(workflowId, sha);
		assert.ok(
			passed,
			`Released commit has no successful ${workflowId} checks on main`,
		);
	}

	const manifest = await input.api.getJsonContent("package.json", sha);
	const { version } = assertReleaseTagMatchesManifest({
		tag: input.tag,
		manifest,
	});
	const tarballName = sdkTarballAssetName(version);

	const assets = await input.api.listReleaseAssets(releaseId);
	assert.deepEqual(
		assets.map((asset) => asset.name).sort(),
		expectedReleaseAssets(version),
		"Published release assets do not match expected SDK release assets",
	);
	for (const asset of assets) {
		assert.ok(
			asset.state === "uploaded" && asset.size > 0,
			`Published release asset ${asset.name} is incomplete`,
		);
	}

	const sumsAsset = assets.find((asset) => asset.name === "SHA256SUMS");
	const tarballAsset = assets.find((asset) => asset.name === tarballName);
	const licenseAsset = assets.find((asset) => asset.name === "LICENSE");
	assert.ok(
		sumsAsset && tarballAsset && licenseAsset,
		"Missing SHA256SUMS, LICENSE or SDK tarball",
	);

	const sumsText = new TextDecoder().decode(
		await input.api.downloadAsset(sumsAsset.id),
	);
	const tarballBytes = await input.api.downloadAsset(tarballAsset.id);
	const licenseBytes = await input.api.downloadAsset(licenseAsset.id);

	verifyAssetChecksums(
		sumsText,
		{
			LICENSE: licenseBytes,
			[tarballName]: tarballBytes,
		},
		["LICENSE", tarballName],
	);

	const packedManifest = readPackedPackageJson(tarballBytes);
	assertReleaseTagMatchesManifest({
		tag: input.tag,
		manifest,
		packedManifest,
	});

	return {
		releaseId,
		releaseUrl,
		tag: input.tag,
		version,
		sha,
		tarballName,
		tarballBytes,
		expectedSri: sha512Sri(tarballBytes),
	};
}

export function formatPublishSummary(input: {
	pkg: string;
	version: string;
	outcome: PublishResult["outcome"];
	distTag: string | null;
	integrity: string;
	releaseUrl: string;
	sha: string;
}): string {
	return [
		"### npm SDK Publication",
		"",
		`- Package: \`${input.pkg}@${input.version}\``,
		`- Outcome: \`${input.outcome}\``,
		`- Dist-tag: \`${input.distTag ?? "existing"}\``,
		`- Registry integrity: \`${input.integrity}\``,
		`- GitHub release: ${input.releaseUrl}`,
		`- Release SHA: \`${input.sha}\``,
		"",
	].join("\n");
}

function formatTrustedPublisherHint(tag: string, repo: string): string {
	return [
		"### npm Publication Action Required",
		"",
		`Publishing \`${sdkPackageName}\` via npm OIDC trusted publishing failed for \`${tag}\`.`,
		"If `keyzori/sdk` is not yet linked as a trusted publisher on npmjs.com:",
		"",
		`1. Open package settings for \`${sdkPackageName}\` on npmjs.com and add a GitHub Actions trusted publisher for repository \`${repo}\` and workflow \`release.yml\`.`,
		`2. Re-run npm publication without creating a new tag: \`gh workflow run release.yml -R ${repo} -f recover-npm-tag=${tag}\`.`,
		"",
	].join("\n");
}

function requiredEnv(key: string): string {
	const value = Bun.env[key];
	assert.ok(value, `Missing ${key}`);
	return value;
}

function createGithubVerificationApi(
	apiUrl: string,
	repo: string,
	token: string,
): ReleaseVerificationApi {
	const base = `${apiUrl}/repos/${repo}`;
	const requestJson = async (url: string): Promise<Record<string, unknown>> => {
		const response = await fetch(url, {
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/vnd.github+json",
				"User-Agent": "keyzori-sdk-npm-release",
			},
		});
		assert.ok(response.ok, `GitHub API failed (${response.status}): ${url}`);
		return asObject(await response.json(), "GitHub API response");
	};
	return {
		getReleaseById: (releaseId) => requestJson(`${base}/releases/${releaseId}`),
		getReleaseByTag: (tag) =>
			requestJson(`${base}/releases/tags/${encodeURIComponent(tag)}`),
		getTagCommitSha: async (tag) => {
			const commit = await requestJson(
				`${base}/commits/${encodeURIComponent(`tags/${tag}`)}`,
			);
			return String(commit.sha ?? "");
		},
		getMainRefSha: async () => {
			const ref = await requestJson(`${base}/git/ref/heads/main`);
			const obj = asObject(ref.object, "main ref object");
			return String(obj.sha ?? "");
		},
		isAncestorOfMain: async (sha, mainSha) => {
			const cmp = await requestJson(
				`${base}/compare/${encodeURIComponent(`${sha}...${mainSha}`)}`,
			);
			const baseCommit = asObject(cmp.base_commit, "compare base commit");
			return (
				baseCommit.sha === sha &&
				(cmp.status === "ahead" || cmp.status === "identical")
			);
		},
		hasSuccessfulMainPushRun: async (workflowId, sha) => {
			const data = await requestJson(
				`${base}/actions/workflows/${encodeURIComponent(workflowId)}/runs?head_sha=${encodeURIComponent(sha)}&branch=main&event=push&per_page=100`,
			);
			const runs = Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
			const latest = runs
				.map((entry) => asObject(entry, "workflow run"))
				.sort((a, b) => Number(b.id) - Number(a.id))[0];
			return latest?.conclusion === "success";
		},
		getJsonContent: async (path, ref) => {
			const data = await requestJson(
				`${base}/contents/${path}?ref=${encodeURIComponent(ref)}`,
			);
			assert.equal(data.type, "file", `Expected file at ${path}`);
			assert.equal(data.encoding, "base64", `Expected base64 at ${path}`);
			return JSON.parse(
				Buffer.from(String(data.content), "base64").toString("utf8"),
			);
		},
		listReleaseAssets: async (releaseId) => {
			const response = await fetch(
				`${base}/releases/${releaseId}/assets?per_page=100`,
				{
					headers: {
						Authorization: `Bearer ${token}`,
						Accept: "application/vnd.github+json",
						"User-Agent": "keyzori-sdk-npm-release",
					},
				},
			);
			assert.ok(
				response.ok,
				`Failed to list release assets (${response.status})`,
			);
			const list = await response.json();
			assert.ok(Array.isArray(list), "Expected release assets array");
			return list.map((entry) => {
				const record = asObject(entry, "release asset");
				return {
					id: Number(record.id),
					name: String(record.name),
					state: String(record.state),
					size: Number(record.size),
				};
			});
		},
		downloadAsset: async (assetId) => {
			const response = await fetch(`${base}/releases/assets/${assetId}`, {
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: "application/octet-stream",
					"User-Agent": "keyzori-sdk-npm-release",
				},
			});
			assert.ok(
				response.ok,
				`Failed to download release asset ${assetId} (${response.status})`,
			);
			return new Uint8Array(await response.arrayBuffer());
		},
	};
}

function createNpmRegistryClient(registryUrl: string): RegistryClient {
	return {
		async getVersion(pkg, version) {
			const response = await fetch(
				`${registryUrl}/${encodeURIComponent(pkg)}/${encodeURIComponent(version)}`,
				{ headers: { Accept: "application/json" } },
			);
			if (response.status === 404) return { status: "not_found" };
			assert.ok(
				response.ok,
				`npm registry lookup for ${pkg}@${version} failed with HTTP ${response.status}`,
			);
			const body = asObject(await response.json(), "npm version metadata");
			assert.equal(body.name, pkg, "Registry package name mismatch");
			assert.equal(body.version, version, "Registry package version mismatch");
			const dist = body.dist ? asObject(body.dist, "npm dist") : {};
			return {
				status: "found",
				name: String(body.name),
				version: String(body.version),
				integrity:
					typeof dist.integrity === "string" ? dist.integrity : undefined,
			};
		},
		async getDistTags(pkg) {
			const response = await fetch(
				`${registryUrl}/${encodeURIComponent(pkg)}`,
				{ headers: { Accept: "application/json" } },
			);
			if (response.status === 404) return {};
			assert.ok(
				response.ok,
				`npm registry lookup for ${pkg} failed with HTTP ${response.status}`,
			);
			const body = asObject(await response.json(), "npm package metadata");
			const tags = body["dist-tags"]
				? asObject(body["dist-tags"], "npm dist-tags")
				: {};
			const result: Record<string, string> = {};
			for (const [key, value] of Object.entries(tags)) {
				if (typeof value === "string") result[key] = value;
			}
			return result;
		},
		async publishTarball({ tarballPath, distTag }) {
			// Enforce tokenless OIDC trusted publishing by stripping auth token variables.
			const cleanEnv = { ...process.env };
			delete cleanEnv.NPM_TOKEN;
			delete cleanEnv.NODE_AUTH_TOKEN;

			const proc = Bun.spawn(
				[
					"npm",
					"publish",
					tarballPath,
					"--tag",
					distTag,
					"--ignore-scripts",
					"--provenance",
				],
				{
					stdout: "inherit",
					stderr: "inherit",
					env: cleanEnv,
				},
			);
			const code = await proc.exited;
			if (code !== 0) {
				throw new Error(`npm publish exited with code ${code}`);
			}
		},
	};
}

async function main() {
	const modeRaw = Bun.env.MODE ?? "release";
	assert.ok(
		modeRaw === "release" || modeRaw === "recover",
		`Invalid npm release mode: ${modeRaw}`,
	);
	const tag = requiredEnv("RELEASE_TAG");
	const repo = requiredEnv("GITHUB_REPOSITORY");
	const releaseIdRaw = Bun.env.RELEASE_ID;
	const releaseSha = Bun.env.RELEASE_SHA;
	const api = createGithubVerificationApi(
		Bun.env.GITHUB_API_URL ?? "https://api.github.com",
		repo,
		requiredEnv("GH_TOKEN"),
	);

	const verified = await verifyPublishedRelease({
		mode: modeRaw,
		tag,
		expectedReleaseId:
			modeRaw === "release" && releaseIdRaw ? Number(releaseIdRaw) : undefined,
		expectedSha: modeRaw === "release" && releaseSha ? releaseSha : undefined,
		api,
	});

	const tempDir = await mkdtemp(join(tmpdir(), "keyzori-npm-"));
	try {
		const tarballPath = join(tempDir, verified.tarballName);
		await Bun.write(tarballPath, verified.tarballBytes);

		const result = await publishPackageToRegistry({
			pkg: sdkPackageName,
			version: verified.version,
			tarballPath,
			expectedSri: verified.expectedSri,
			client: createNpmRegistryClient("https://registry.npmjs.org"),
		});

		const summary = formatPublishSummary({
			pkg: sdkPackageName,
			version: verified.version,
			outcome: result.outcome,
			distTag: result.distTag,
			integrity: result.integrity,
			releaseUrl: verified.releaseUrl,
			sha: verified.sha,
		});
		console.log(summary);
		if (Bun.env.GITHUB_STEP_SUMMARY) {
			await appendFile(Bun.env.GITHUB_STEP_SUMMARY, summary);
		}
	} catch (error) {
		const hint = formatTrustedPublisherHint(tag, repo);
		console.error(hint);
		if (Bun.env.GITHUB_STEP_SUMMARY) {
			await appendFile(Bun.env.GITHUB_STEP_SUMMARY, hint);
		}
		throw error;
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

if (import.meta.main) await main();
