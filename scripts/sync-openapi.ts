import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const serverRepository = "keyzori/Keyzori";
export const v3TagPattern = /^v(3\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const sha256Pattern = /^[a-f0-9]{64}$/;

export type OpenApiSourceManifest = {
	repository: "keyzori/Keyzori";
	tag: string;
	sha256: string;
};

const scriptDir = resolve(import.meta.dir);
const root = resolve(scriptDir, "..");
const toolingDir = resolve(root, "tooling");
const packageJsonPath = resolve(root, "package.json");
const versionPath = resolve(root, "src/version.ts");
const openapiDir = resolve(root, "openapi");
const openapiPath = resolve(openapiDir, "openapi.json");
const sourcePath = resolve(openapiDir, "source.json");
const generatedPath = resolve(root, "src/types/generated/http.d.ts");
const bunBin = process.execPath;
const openapiTypescriptCli = resolve(
	toolingDir,
	"node_modules/openapi-typescript/bin/cli.js",
);

export function sha256Hex(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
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

export function verifyOpenApiSha256(
	openapiBytes: Uint8Array,
	sumsText: string,
): string {
	assert.ok(openapiBytes.length > 0, "Downloaded openapi.json is empty");
	const sums = parseSha256Sums(sumsText);
	const expected = sums.get("openapi.json");
	assert.ok(expected, "SHA256SUMS does not contain an entry for openapi.json");
	const actual = sha256Hex(openapiBytes);
	assert.equal(
		actual,
		expected,
		`openapi.json SHA-256 mismatch: expected ${expected}, got ${actual}`,
	);
	return actual;
}

export function extractOpenApiInfoVersion(openapiBytes: Uint8Array): string {
	const parsed: unknown = JSON.parse(new TextDecoder().decode(openapiBytes));
	assert.ok(
		parsed !== null && typeof parsed === "object" && !Array.isArray(parsed),
		"openapi/openapi.json must contain a JSON object",
	);
	const info = (parsed as Record<string, unknown>).info;
	assert.ok(
		info !== null && typeof info === "object" && !Array.isArray(info),
		"openapi/openapi.json must contain an info object",
	);
	const version = (info as Record<string, unknown>).version;
	assert.ok(
		typeof version === "string" && version.length > 0,
		"openapi/openapi.json info.version must be a non-empty string",
	);
	return version;
}

export function validateSourceManifest(
	source: unknown,
	actualSha256: string,
): OpenApiSourceManifest {
	assert.ok(
		source !== null && typeof source === "object" && !Array.isArray(source),
		"openapi/source.json must contain a JSON object",
	);
	const record = source as Record<string, unknown>;
	if (record.source === "local") {
		throw new Error(
			"Refusing local OpenAPI source in openapi/source.json; synchronise from a published keyzori/Keyzori release tag before merging",
		);
	}
	assert.equal(
		record.source,
		undefined,
		`Unexpected source field in openapi/source.json: ${String(record.source)}`,
	);
	if (record.bootstrap !== undefined) {
		throw new Error(
			"Refusing bootstrap OpenAPI source in openapi/source.json; synchronise from a published keyzori/Keyzori release tag",
		);
	}
	assert.equal(
		record.repository,
		serverRepository,
		`openapi/source.json repository must be "${serverRepository}"`,
	);
	assert.ok(
		typeof record.tag === "string" && v3TagPattern.test(record.tag),
		`openapi/source.json tag must be a valid v3 release tag, got ${String(record.tag)}`,
	);
	assert.ok(
		typeof record.sha256 === "string" && sha256Pattern.test(record.sha256),
		"openapi/source.json sha256 must be a lowercase 64-character hex digest",
	);
	assert.equal(
		actualSha256,
		record.sha256,
		`openapi/openapi.json SHA-256 mismatch: expected ${record.sha256}, got ${actualSha256}`,
	);
	return {
		repository: serverRepository,
		tag: record.tag,
		sha256: record.sha256,
	};
}

export function formatVersionModule(version: string): string {
	return `export const SDK_VERSION = ${JSON.stringify(version)};\n`;
}

export function parseSdkVersionSource(source: string): string {
	const match = /^export const SDK_VERSION = "([^"]+)";\s*$/.exec(
		source.trim(),
	);
	assert.ok(
		match?.[1],
		'src/version.ts must export `export const SDK_VERSION = "<version>";`',
	);
	return match[1];
}

export function validateOfflineVersionParity(input: {
	packageVersion: unknown;
	sdkVersion: string;
	sourceTag: string;
	openapiInfoVersion: string;
}): string {
	assert.ok(
		typeof input.packageVersion === "string" && input.packageVersion.length > 0,
		"package.json version must be a non-empty string",
	);
	assert.equal(
		input.sdkVersion,
		input.packageVersion,
		`Lockstep version mismatch: src/version.ts SDK_VERSION ${input.sdkVersion} does not match package.json version ${input.packageVersion}`,
	);
	const expectedTag = `v${input.packageVersion}`;
	assert.equal(
		input.sourceTag,
		expectedTag,
		`Lockstep version mismatch: openapi/source.json tag ${input.sourceTag} does not match package.json version ${input.packageVersion}`,
	);
	assert.equal(
		input.openapiInfoVersion,
		input.packageVersion,
		`Lockstep version mismatch: openapi.json info.version ${input.openapiInfoVersion} does not match package.json version ${input.packageVersion}`,
	);
	return input.packageVersion;
}

export async function verifyPublishedServerRelease(input: {
	tag: string;
	fetchFn?: typeof fetch;
	githubToken?: string;
	apiUrl?: string;
}): Promise<{ tag: string; version: string }> {
	const match = v3TagPattern.exec(input.tag);
	assert.ok(match?.[1], `Invalid v3 release tag: ${input.tag}`);
	const fetchImpl = input.fetchFn ?? fetch;
	const apiUrl = (input.apiUrl ?? "https://api.github.com").replace(/\/$/, "");
	const headers: Record<string, string> = {
		Accept: "application/vnd.github+json",
		"User-Agent": "keyzori-sdk-sync",
	};
	if (input.githubToken) {
		headers.Authorization = `Bearer ${input.githubToken}`;
	}
	const response = await fetchImpl(
		`${apiUrl}/repos/${serverRepository}/releases/tags/${encodeURIComponent(input.tag)}`,
		{ headers },
	);
	assert.ok(
		response.ok,
		`Published server release ${serverRepository}@${input.tag} not found (HTTP ${response.status})`,
	);
	const release: unknown = await response.json();
	assert.ok(
		release !== null && typeof release === "object" && !Array.isArray(release),
		"Invalid GitHub release payload",
	);
	const record = release as Record<string, unknown>;
	assert.equal(
		record.tag_name,
		input.tag,
		`Server release tag mismatch: expected ${input.tag}, got ${String(record.tag_name)}`,
	);
	assert.equal(
		record.draft,
		false,
		`Refusing draft server release ${serverRepository}@${input.tag}`,
	);
	return { tag: input.tag, version: match[1] };
}

/** Rewrite cyclic MetadataValue indexed accesses so generated types stay portable under strict TypeScript. */
export function makeGeneratedTypesPortable(source: string): string {
	if (source.includes("type _MetadataValue =")) {
		return source;
	}
	const cyclicPattern =
		/MetadataValue:\s*(?:\|\s*)?string\s*\|\s*number\s*\|\s*boolean\s*\|\s*null\s*\|\s*components\["schemas"\]\["MetadataValue"\]\[\]\s*\|\s*\{\s*\[key: string\]: components\["schemas"\]\["MetadataValue"\];\s*\};\s*Metadata: \{\s*\[key: string\]: components\["schemas"\]\["MetadataValue"\];\s*\};/;
	assert.ok(
		cyclicPattern.test(source),
		"Expected MetadataValue schema in generated OpenAPI declarations",
	);
	const helpers = [
		"type _MetadataValue =",
		"\t| string",
		"\t| number",
		"\t| boolean",
		"\t| null",
		"\t| _MetadataValue[]",
		"\t| _Metadata;",
		"interface _Metadata {",
		"\t[key: string]: _MetadataValue;",
		"}",
		"",
	].join("\n");
	return (
		helpers +
		source.replace(
			cyclicPattern,
			"MetadataValue: _MetadataValue;\n\t\tMetadata: _Metadata;",
		)
	);
}

async function run(command: string[], cwd: string): Promise<void> {
	const child = Bun.spawn(command, {
		cwd,
		stdout: "inherit",
		stderr: "inherit",
	});
	const code = await child.exited;
	if (code !== 0) {
		throw new Error(`Command failed (${code}): ${command.join(" ")}`);
	}
}

async function ensureToolingInstalled(): Promise<void> {
	const marker = Bun.file(
		resolve(toolingDir, "node_modules/openapi-typescript/package.json"),
	);
	if (await marker.exists()) return;
	await run(
		[bunBin, "install", "--frozen-lockfile", "--cwd", toolingDir],
		root,
	);
}

async function generatePortableDeclarations(
	inputSpecPath: string,
	outputDtsPath: string,
): Promise<void> {
	await ensureToolingInstalled();
	await run(
		[
			bunBin,
			openapiTypescriptCli,
			inputSpecPath,
			"-o",
			outputDtsPath,
			"--default-non-nullable",
			"false",
		],
		toolingDir,
	);
	const raw = await Bun.file(outputDtsPath).text();
	await Bun.write(outputDtsPath, makeGeneratedTypesPortable(raw));
}

async function syncFromTag(tag: string): Promise<void> {
	const token = Bun.env.GH_TOKEN || Bun.env.GITHUB_TOKEN;
	const { version } = await verifyPublishedServerRelease({
		tag,
		githubToken: token,
		apiUrl: Bun.env.GITHUB_API_URL,
	});

	const baseUrl = `https://github.com/${serverRepository}/releases/download/${encodeURIComponent(tag)}`;
	const [specRes, sumsRes] = await Promise.all([
		fetch(`${baseUrl}/openapi.json`, {
			headers: { "User-Agent": "keyzori-sdk-sync" },
		}),
		fetch(`${baseUrl}/SHA256SUMS`, {
			headers: { "User-Agent": "keyzori-sdk-sync" },
		}),
	]);
	assert.ok(
		specRes.ok,
		`Failed to download openapi.json for ${tag} (HTTP ${specRes.status})`,
	);
	assert.ok(
		sumsRes.ok,
		`Failed to download SHA256SUMS for ${tag} (HTTP ${sumsRes.status})`,
	);

	const specBytes = new Uint8Array(await specRes.arrayBuffer());
	const sumsText = await sumsRes.text();
	const digest = verifyOpenApiSha256(specBytes, sumsText);
	const infoVersion = extractOpenApiInfoVersion(specBytes);
	assert.equal(
		infoVersion,
		version,
		`Downloaded openapi.json info.version (${infoVersion}) does not match release tag ${tag}`,
	);

	const pkg = (await Bun.file(packageJsonPath).json()) as Record<
		string,
		unknown
	>;
	pkg.version = version;

	await mkdir(openapiDir, { recursive: true });
	await mkdir(dirname(generatedPath), { recursive: true });
	await Bun.write(packageJsonPath, `${JSON.stringify(pkg, null, "\t")}\n`);
	await Bun.write(versionPath, formatVersionModule(version));
	await Bun.write(openapiPath, specBytes);
	await Bun.write(
		sourcePath,
		`${JSON.stringify(
			{
				repository: serverRepository,
				tag,
				sha256: digest,
			},
			null,
			"\t",
		)}\n`,
	);

	await generatePortableDeclarations(openapiPath, generatedPath);
	await run(
		[
			bunBin,
			"fmt",
			"--no-script",
			packageJsonPath,
			versionPath,
			generatedPath,
			sourcePath,
		],
		root,
	);
	console.log(
		`Synchronised OpenAPI specification and SDK version ${version} from ${serverRepository}@${tag} (${digest})`,
	);
}

async function syncFromLocal(rawPath?: string): Promise<void> {
	const inputPath = rawPath
		? resolve(rawPath)
		: resolve(root, "../server/dist/server/openapi.json");
	const inputFile = Bun.file(inputPath);
	assert.ok(
		await inputFile.exists(),
		`Local OpenAPI file not found: ${inputPath}`,
	);
	const specBytes = await inputFile.bytes();
	assert.ok(specBytes.length > 0, `Local OpenAPI file is empty: ${inputPath}`);
	const digest = sha256Hex(specBytes);

	await mkdir(openapiDir, { recursive: true });
	await mkdir(dirname(generatedPath), { recursive: true });
	await Bun.write(openapiPath, specBytes);
	await Bun.write(
		sourcePath,
		`${JSON.stringify(
			{
				source: "local",
				sha256: digest,
			},
			null,
			"\t",
		)}\n`,
	);

	await generatePortableDeclarations(openapiPath, generatedPath);
	await run([bunBin, "fmt", "--no-script", generatedPath, sourcePath], root);
	console.log(
		`Synchronised local OpenAPI specification from ${inputPath} (${digest})`,
	);
}

async function checkSpec(): Promise<void> {
	const pkgFile = Bun.file(packageJsonPath);
	const verFile = Bun.file(versionPath);
	const specFile = Bun.file(openapiPath);
	const srcFile = Bun.file(sourcePath);
	const committedFile = Bun.file(generatedPath);

	assert.ok(await pkgFile.exists(), "Missing package.json");
	assert.ok(await verFile.exists(), "Missing src/version.ts");
	assert.ok(await specFile.exists(), "Missing openapi/openapi.json");
	assert.ok(await srcFile.exists(), "Missing openapi/source.json");
	assert.ok(
		await committedFile.exists(),
		"Missing src/types/generated/http.d.ts",
	);

	const pkgJson = (await pkgFile.json()) as Record<string, unknown>;
	const sdkVersion = parseSdkVersionSource(await verFile.text());
	const specBytes = await specFile.bytes();
	const actualSha256 = sha256Hex(specBytes);
	const sourceJson: unknown = await srcFile.json();
	const manifest = validateSourceManifest(sourceJson, actualSha256);
	const openapiInfoVersion = extractOpenApiInfoVersion(specBytes);
	validateOfflineVersionParity({
		packageVersion: pkgJson.version,
		sdkVersion,
		sourceTag: manifest.tag,
		openapiInfoVersion,
	});

	const tempDir = await mkdtemp(join(tmpdir(), "keyzori-spec-check-"));
	try {
		const tempOutput = join(tempDir, "http.d.ts");
		await generatePortableDeclarations(openapiPath, tempOutput);
		await cp(resolve(root, ".editorconfig"), join(tempDir, ".editorconfig"));
		await cp(resolve(root, "bunfig.toml"), join(tempDir, "bunfig.toml"));
		await run([bunBin, "fmt", "--no-script", "http.d.ts"], tempDir);

		const generated = await Bun.file(tempOutput).text();
		const committed = await committedFile.text();
		assert.equal(
			committed,
			generated,
			"Committed src/types/generated/http.d.ts differs from regenerated OpenAPI declarations. Run bun run spec:sync --tag <tag>.",
		);
		console.log(
			`Verified OpenAPI snapshot ${manifest.repository}@${manifest.tag} (${manifest.sha256})`,
		);
	} finally {
		await rm(tempDir, { recursive: true, force: true });
	}
}

async function main(): Promise<void> {
	const args = Bun.argv.slice(2);
	if (args.length === 1 && args[0] === "--check") {
		await checkSpec();
		return;
	}
	if (args[0] === "--tag" && args.length === 2 && args[1]) {
		await syncFromTag(args[1]);
		return;
	}
	if (args[0] === "--local" && (args.length === 1 || args.length === 2)) {
		await syncFromLocal(args[1]);
		return;
	}
	throw new Error(
		"Usage: bun scripts/sync-openapi.ts [--tag <v3.x.y> | --local [path] | --check]",
	);
}

if (import.meta.main) await main();
