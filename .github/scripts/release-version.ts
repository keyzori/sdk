import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";

export const sdkPackageName = "keyzori";
export const v3SemverPattern = /^3\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const v3TagPattern = /^v(3\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;

type PackageManifest = {
	name: string;
	version: string;
};

function asObject(value: unknown, label: string): Record<string, unknown> {
	assert.ok(
		value && typeof value === "object" && !Array.isArray(value),
		`Invalid ${label}`,
	);
	return Object.fromEntries(Object.entries(value));
}

export function assertPackageManifest(
	manifest: unknown,
	label: string,
): PackageManifest {
	const record = asObject(manifest, label);
	assert.equal(typeof record.name, "string", `Missing string name in ${label}`);
	assert.equal(
		typeof record.version,
		"string",
		`Missing string version in ${label}`,
	);
	const name = String(record.name);
	const version = String(record.version);
	assert.ok(name.length > 0, `Empty name in ${label}`);
	assert.match(version, v3SemverPattern, `Invalid v3 version in ${label}`);
	return { name, version };
}

export function assertReleaseTagMatchesManifest(input: {
	tag: string;
	manifest: unknown;
	packedManifest?: unknown;
}): { version: string } {
	const tagMatch = v3TagPattern.exec(input.tag);
	assert.ok(tagMatch?.[1], `Invalid v3 release tag: ${input.tag}`);
	const pkg = assertPackageManifest(input.manifest, "package.json");
	assert.equal(
		pkg.name,
		sdkPackageName,
		`Package name must be "${sdkPackageName}"`,
	);
	assert.equal(
		input.tag,
		`v${pkg.version}`,
		`Release tag ${input.tag} does not match manifest version ${pkg.version}`,
	);
	if (input.packedManifest !== undefined) {
		const packed = assertPackageManifest(
			input.packedManifest,
			"packed package.json",
		);
		assert.equal(
			packed.name,
			sdkPackageName,
			`Packed package name must be "${sdkPackageName}"`,
		);
		assert.equal(
			packed.version,
			pkg.version,
			`Packed SDK version ${packed.version} does not match release version ${pkg.version}`,
		);
	}
	return { version: pkg.version };
}

function readAscii(bytes: Uint8Array, start: number, length: number): string {
	const slice = bytes.subarray(start, start + length);
	const nul = slice.indexOf(0);
	return new TextDecoder().decode(nul === -1 ? slice : slice.subarray(0, nul));
}

function verifyTarChecksum(header: Uint8Array): void {
	const raw = readAscii(header, 148, 8).trim();
	const expected = Number.parseInt(raw, 8);
	assert.ok(Number.isFinite(expected), "Invalid tar header checksum");
	let sum = 0;
	for (let i = 0; i < 512; i++) {
		sum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0);
	}
	assert.equal(sum, expected, "Corrupt tar header checksum");
}

function parsePaxPath(data: Uint8Array): string | undefined {
	const text = new TextDecoder().decode(data);
	for (const line of text.split("\n")) {
		const space = line.indexOf(" ");
		if (space === -1) continue;
		const rest = line.slice(space + 1);
		if (rest.startsWith("path=")) return rest.slice(5);
	}
	return undefined;
}

/** Extract and parse package/package.json directly from a gzipped tarball without external tools. */
export function readPackedPackageJson(tgzBytes: Uint8Array): unknown {
	const tar = new Uint8Array(gunzipSync(tgzBytes));
	assert.equal(tar.length % 512, 0, "Invalid tar block alignment");
	let offset = 0;
	let paxPath: string | undefined;
	let gnuLongName: string | undefined;
	let found: unknown;
	let seen = false;

	while (offset + 512 <= tar.length) {
		const header = tar.subarray(offset, offset + 512);
		offset += 512;
		if (header.every((byte) => byte === 0)) break;

		verifyTarChecksum(header);
		const sizeRaw = readAscii(header, 124, 12).trim();
		const size = sizeRaw ? Number.parseInt(sizeRaw, 8) : 0;
		assert.ok(
			Number.isSafeInteger(size) && size >= 0,
			"Invalid tar entry size",
		);
		const paddedSize = Math.ceil(size / 512) * 512;
		assert.ok(offset + paddedSize <= tar.length, "Truncated tar entry");

		const typeFlag = String.fromCharCode(header[156] ?? 0);
		const name = readAscii(header, 0, 100);
		const prefix = readAscii(header, 345, 155);
		const rawPath = prefix ? `${prefix}/${name}` : name;
		const data = tar.subarray(offset, offset + size);
		offset += paddedSize;

		if (typeFlag === "x") {
			paxPath = parsePaxPath(data);
			continue;
		}
		if (typeFlag === "L") {
			gnuLongName = new TextDecoder().decode(data).replace(/\0+$/, "");
			continue;
		}

		const resolved = (paxPath ?? gnuLongName ?? rawPath).replace(/^\.\//, "");
		paxPath = undefined;
		gnuLongName = undefined;

		if (
			(typeFlag === "0" || typeFlag === "\0") &&
			resolved === "package/package.json"
		) {
			assert.ok(!seen, "Duplicate package/package.json in tarball");
			seen = true;
			found = JSON.parse(new TextDecoder().decode(data));
		}
	}

	assert.ok(seen, "Missing package/package.json in tarball");
	return found;
}

async function main() {
	const mode = Bun.argv[2] ?? "release";
	const manifest = await Bun.file("package.json").json();
	const tag = Bun.env.RELEASE_TAG;
	assert.ok(tag, "Missing RELEASE_TAG");
	const tarballPath = Bun.env.TARBALL_PATH ?? Bun.argv[3];
	if (mode === "packed") {
		assert.ok(tarballPath, "Missing TARBALL_PATH for packed verification");
	}
	const packedManifest = tarballPath
		? readPackedPackageJson(await Bun.file(tarballPath).bytes())
		: undefined;
	const { version } = assertReleaseTagMatchesManifest({
		tag,
		manifest,
		packedManifest,
	});
	console.log(`Verified release ${tag} (${version})`);
}

if (import.meta.main) await main();
