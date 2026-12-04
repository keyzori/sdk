import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	assertReleaseTagMatchesManifest,
	readPackedPackageJson,
	v3SemverPattern,
} from "./release-version";

export type DraftAssetInfo = {
	id: number;
	name: string;
	state: string;
	size: number;
};

function asObject(value: unknown, label: string): Record<string, unknown> {
	assert.ok(
		value && typeof value === "object" && !Array.isArray(value),
		`Invalid ${label}`,
	);
	return Object.fromEntries(Object.entries(value));
}

export function sdkTarballAssetName(version: string): string {
	assert.match(version, v3SemverPattern, `Invalid v3 semver: ${version}`);
	return `keyzori-${version}.tgz`;
}

export function expectedReleaseAssets(version: string): string[] {
	return ["LICENSE", "SHA256SUMS", sdkTarballAssetName(version)].sort();
}

export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

export function sha512Sri(bytes: Uint8Array): string {
	return `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
}

export function parseSha256Sums(text: string): Map<string, string> {
	const result = new Map<string, string>();
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = /^([a-f0-9]{64}) [ *]([^\r\n]+)$/.exec(line);
		assert.ok(match?.[1] && match[2], `Malformed SHA256SUMS line: ${line}`);
		const name = match[2];
		assert.ok(
			!name.includes("/") && !name.includes("\\") && !name.includes(".."),
			`Unsafe asset name in SHA256SUMS: ${name}`,
		);
		assert.ok(!result.has(name), `Duplicate asset in SHA256SUMS: ${name}`);
		result.set(name, match[1]);
	}
	assert.ok(result.size > 0, "Empty SHA256SUMS");
	return result;
}

export function formatSha256Sums(entries: Record<string, Uint8Array>): string {
	const names = Object.keys(entries).sort();
	return (
		names
			.map((name) => {
				const bytes = entries[name];
				assert.ok(bytes, `Missing bytes for ${name}`);
				return `${sha256Hex(bytes)}  ${name}`;
			})
			.join("\n") + "\n"
	);
}

export function verifyAssetChecksums(
	sumsText: string,
	files: Record<string, Uint8Array>,
	requiredNames: readonly string[],
): Map<string, string> {
	const parsed = parseSha256Sums(sumsText);
	assert.deepEqual(
		[...parsed.keys()].sort(),
		[...requiredNames].sort(),
		"SHA256SUMS asset list does not match expected release assets",
	);
	for (const name of requiredNames) {
		const bytes = files[name];
		assert.ok(bytes && bytes.length > 0, `Missing or empty asset: ${name}`);
		const expected = parsed.get(name);
		const actual = sha256Hex(bytes);
		assert.equal(
			actual,
			expected,
			`SHA-256 mismatch for ${name}: expected ${expected}, got ${actual}`,
		);
	}
	return parsed;
}

/**
 * Reuse an existing verified tarball on draft recovery, or pack once on a fresh draft.
 * Fails visibly if SHA256SUMS and the tarball asset disagree.
 */
export async function reconcileDraftTarball(input: {
	tarballName: string;
	existingAssets: readonly DraftAssetInfo[];
	downloadAsset: (assetId: number) => Promise<Uint8Array>;
	packTarball: () => Promise<Uint8Array>;
	verifyTarball: (bytes: Uint8Array) => Promise<void>;
}): Promise<{
	bytes: Uint8Array;
	sha256: string;
	reused: boolean;
}> {
	const existingSumsAsset = input.existingAssets.find(
		(asset) => asset.name === "SHA256SUMS",
	);
	let existingSums: Map<string, string> | null = null;
	if (existingSumsAsset) {
		assert.ok(
			existingSumsAsset.state === "uploaded" && existingSumsAsset.size > 0,
			"Existing draft SHA256SUMS asset is incomplete",
		);
		const sumsBytes = await input.downloadAsset(existingSumsAsset.id);
		existingSums = parseSha256Sums(new TextDecoder().decode(sumsBytes));
	}

	const existingTarball = input.existingAssets.find(
		(asset) => asset.name === input.tarballName,
	);
	if (existingTarball) {
		assert.ok(
			existingTarball.state === "uploaded" && existingTarball.size > 0,
			`Existing draft tarball ${input.tarballName} is incomplete`,
		);
		const existingBytes = await input.downloadAsset(existingTarball.id);
		const actualDigest = sha256Hex(existingBytes);
		if (existingSums) {
			const recordedDigest = existingSums.get(input.tarballName);
			assert.ok(
				recordedDigest,
				`Existing draft SHA256SUMS is missing ${input.tarballName}`,
			);
			assert.equal(
				actualDigest,
				recordedDigest,
				`Conflicting digest for existing draft tarball ${input.tarballName}`,
			);
		}
		await input.verifyTarball(existingBytes);
		return {
			bytes: existingBytes,
			sha256: actualDigest,
			reused: true,
		};
	}

	if (existingSums?.has(input.tarballName)) {
		throw new Error(
			`Conflicting digest: SHA256SUMS records ${input.tarballName} but the draft asset is missing`,
		);
	}

	const packedBytes = await input.packTarball();
	await input.verifyTarball(packedBytes);
	return {
		bytes: packedBytes,
		sha256: sha256Hex(packedBytes),
		reused: false,
	};
}

function requiredEnv(key: string): string {
	const value = Bun.env[key];
	assert.ok(value, `Missing ${key}`);
	return value;
}

async function githubJson(url: string, token: string): Promise<unknown> {
	const response = await fetch(url, {
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/vnd.github+json",
			"User-Agent": "keyzori-sdk-release-assets",
		},
	});
	assert.ok(
		response.ok,
		`GitHub API request failed (${response.status}): ${url}`,
	);
	return await response.json();
}

async function downloadReleaseAssetBytes(
	apiBase: string,
	assetId: number,
	token: string,
): Promise<Uint8Array> {
	const response = await fetch(`${apiBase}/releases/assets/${assetId}`, {
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/octet-stream",
			"User-Agent": "keyzori-sdk-release-assets",
		},
	});
	assert.ok(
		response.ok,
		`Failed to download release asset ${assetId} (${response.status})`,
	);
	return new Uint8Array(await response.arrayBuffer());
}

function runCommand(cmd: string[], env?: Record<string, string | undefined>) {
	const proc = Bun.spawnSync(cmd, {
		stdout: "inherit",
		stderr: "inherit",
		env: { ...process.env, ...env },
	});
	if (proc.exitCode !== 0) {
		throw new Error(`Command failed (${proc.exitCode}): ${cmd.join(" ")}`);
	}
}

async function main() {
	const mode = Bun.argv[2] ?? "prepare";
	assert.equal(mode, "prepare", `Unknown release-assets mode: ${mode}`);

	const tag = requiredEnv("RELEASE_TAG");
	const releaseId = requiredEnv("RELEASE_ID");
	assert.match(releaseId, /^[1-9]\d*$/, "Invalid RELEASE_ID");
	const token = requiredEnv("GH_TOKEN");
	const repo = requiredEnv("GITHUB_REPOSITORY");
	const apiUrl = Bun.env.GITHUB_API_URL ?? "https://api.github.com";
	const apiBase = `${apiUrl}/repos/${repo}`;

	const manifest = await Bun.file("package.json").json();
	const { version } = assertReleaseTagMatchesManifest({ tag, manifest });
	const tarballName = sdkTarballAssetName(version);

	const licenseBytes = await Bun.file("LICENSE").bytes();
	assert.ok(licenseBytes.length > 0, "Empty LICENSE");

	await mkdir("release-artifacts", { recursive: true });
	await Bun.write("release-artifacts/LICENSE", licenseBytes);

	const release = asObject(
		await githubJson(`${apiBase}/releases/${releaseId}`, token),
		"draft release",
	);
	assert.equal(release.draft, true, "Expected draft release");
	assert.equal(release.tag_name, tag, "Release tag mismatch");

	const rawAssets = await githubJson(
		`${apiBase}/releases/${releaseId}/assets?per_page=100`,
		token,
	);
	assert.ok(Array.isArray(rawAssets), "Expected release assets array");
	const existingAssets: DraftAssetInfo[] = rawAssets.map((entry) => {
		const record = asObject(entry, "release asset");
		return {
			id: Number(record.id),
			name: String(record.name),
			state: String(record.state),
			size: Number(record.size),
		};
	});

	const stagedTarballPath = resolve("release-artifacts", tarballName);

	const result = await reconcileDraftTarball({
		tarballName,
		existingAssets,
		downloadAsset: (assetId) =>
			downloadReleaseAssetBytes(apiBase, assetId, token),
		packTarball: async () => {
			const tempDir = await mkdtemp(join(tmpdir(), "keyzori-pack-"));
			try {
				const outPath = join(tempDir, tarballName);
				runCommand([
					process.execPath,
					"pm",
					"pack",
					"--cwd",
					"dist",
					"--filename",
					outPath,
					"--ignore-scripts",
					"--quiet",
				]);
				return await Bun.file(outPath).bytes();
			} finally {
				await rm(tempDir, { recursive: true, force: true });
			}
		},
		verifyTarball: async (bytes) => {
			const packedManifest = readPackedPackageJson(bytes);
			assertReleaseTagMatchesManifest({
				tag,
				manifest,
				packedManifest,
			});
			await Bun.write(stagedTarballPath, bytes);
			runCommand([process.execPath, "run", "check:package"], {
				KZ_SDK_TARBALL: stagedTarballPath,
			});
		},
	});

	const sumsText = formatSha256Sums({
		LICENSE: licenseBytes,
		[tarballName]: result.bytes,
	});
	await Bun.write("release-artifacts/SHA256SUMS", sumsText);
	verifyAssetChecksums(
		sumsText,
		{
			LICENSE: licenseBytes,
			[tarballName]: result.bytes,
		},
		["LICENSE", tarballName],
	);

	const uploadFiles = [
		"release-artifacts/LICENSE",
		"release-artifacts/SHA256SUMS",
	];
	if (!result.reused) {
		uploadFiles.push(`release-artifacts/${tarballName}`);
	}

	runCommand(["gh", "release", "upload", tag, ...uploadFiles, "--clobber"], {
		GH_TOKEN: token,
		GH_REPO: repo,
	});
	console.log(
		`Attached verified release assets for ${tag} (reused tarball: ${result.reused})`,
	);
}

if (import.meta.main) await main();
