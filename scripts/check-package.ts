import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";

const scriptDir = resolve(import.meta.dir);
const repoRoot = resolve(scriptDir, "..");
const distDir = resolve(repoRoot, "dist");
const fixturesDir = resolve(repoRoot, "tests/consumer");
const tscBin = resolve(
	repoRoot,
	"node_modules/.bin",
	process.platform === "win32" ? "tsc.exe" : "tsc",
);

const FORBIDDEN_PACKAGES = [
	"elysia",
	"drizzle-orm",
	"typebox",
	"openapi-typescript",
	"@types/bun",
	"postgres",
	"ioredis",
	"redis",
	"pg",
];

type TarEntry = {
	path: string;
	content: Uint8Array;
};

function readAscii(bytes: Uint8Array, start: number, length: number): string {
	const slice = bytes.subarray(start, start + length);
	const nul = slice.indexOf(0);
	return new TextDecoder().decode(nul === -1 ? slice : slice.subarray(0, nul));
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

function readTarEntries(tgzBytes: Uint8Array): TarEntry[] {
	const tar = new Uint8Array(gunzipSync(tgzBytes));
	assert.equal(tar.length % 512, 0, "Invalid tar block alignment");
	const entries: TarEntry[] = [];
	let offset = 0;
	let paxPath: string | undefined;
	let gnuLongName: string | undefined;

	while (offset + 512 <= tar.length) {
		const header = tar.subarray(offset, offset + 512);
		offset += 512;
		if (header.every((byte) => byte === 0)) break;

		const sizeRaw = readAscii(header, 124, 12).trim();
		const size = sizeRaw ? Number.parseInt(sizeRaw, 8) : 0;
		const paddedSize = Math.ceil(size / 512) * 512;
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

		if (typeFlag === "0" || typeFlag === "\0") {
			entries.push({ path: resolved, content: data });
		}
	}

	return entries;
}

async function runCommand(
	command: string[],
	cwd: string,
	options: {
		env?: Record<string, string | undefined>;
		expectFailure?: boolean;
	} = {},
) {
	const child = Bun.spawn(command, {
		cwd,
		env: { ...process.env, ...options.env },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	if (options.expectFailure) {
		assert.notEqual(
			code,
			0,
			`Expected command to fail, but it succeeded: ${command.join(" ")}`,
		);
		return { code, stdout, stderr };
	}
	if (code !== 0) {
		throw new Error(
			`Command failed (${code}): ${command.join(" ")}\n${stdout}\n${stderr}`,
		);
	}
	return { code, stdout, stderr };
}

function assertPackedContents(
	entries: TarEntry[],
	expectedVersion: string,
): void {
	const paths = new Set(entries.map((entry) => entry.path));
	const requiredPaths = [
		"package/package.json",
		"package/README.md",
		"package/LICENSE",
		"package/index.js",
		"package/index.d.ts",
		"package/types/index.d.ts",
		"package/types/generated/http.d.ts",
	];
	for (const required of requiredPaths) {
		assert.ok(paths.has(required), `Missing packed file: ${required}`);
	}

	for (const path of paths) {
		assert.ok(
			!path.includes("node_modules/"),
			`Forbidden node_modules in tarball: ${path}`,
		);
		assert.ok(!path.includes("/tests/"), `Forbidden tests in tarball: ${path}`);
		assert.ok(
			!path.includes("/server/"),
			`Forbidden server path in tarball: ${path}`,
		);
		assert.ok(
			!(path.endsWith(".ts") && !path.endsWith(".d.ts")),
			`Raw TypeScript source should not be packed: ${path}`,
		);
	}

	const manifestEntry = entries.find(
		(entry) => entry.path === "package/package.json",
	);
	assert.ok(manifestEntry, "Missing package/package.json");
	const manifest = JSON.parse(
		new TextDecoder().decode(manifestEntry.content),
	) as Record<string, unknown>;

	assert.equal(manifest.name, "keyzori");
	assert.equal(manifest.version, expectedVersion);
	assert.equal(manifest.license, "Apache-2.0");
	assert.equal(manifest.type, "module");
	assert.equal(manifest.engines, undefined);
	assert.equal(manifest.packageManager, undefined);
	assert.equal(manifest.dependencies, undefined);
	assert.equal(manifest.devDependencies, undefined);
	assert.equal(manifest.peerDependencies, undefined);
	assert.equal(manifest.optionalDependencies, undefined);

	const exportsField = manifest.exports as Record<
		string,
		Record<string, string>
	>;
	assert.ok(exportsField?.["."], "Missing '.' export in packed package.json");
	assert.ok(
		exportsField?.["./types"],
		"Missing './types' export in packed package.json",
	);
	for (const target of [
		exportsField["."].types,
		exportsField["."].import,
		exportsField["./types"].types,
	]) {
		assert.ok(target, "Missing export target in packed package.json");
		const tarPath = `package/${target.replace(/^\.\//, "")}`;
		assert.ok(
			paths.has(tarPath),
			`Export target missing from tarball: ${tarPath}`,
		);
	}

	for (const entry of entries) {
		if (!entry.path.endsWith(".js") && !entry.path.endsWith(".d.ts")) continue;
		const text = new TextDecoder().decode(entry.content);
		for (const pkg of FORBIDDEN_PACKAGES) {
			const pattern = new RegExp(`["']${pkg}(?:/|["'])`);
			assert.ok(
				!pattern.test(text),
				`Forbidden package import "${pkg}" found in ${entry.path}`,
			);
		}
	}
}

async function main() {
	const rootManifest = (await Bun.file(
		join(repoRoot, "package.json"),
	).json()) as { version: string };

	const externalTarball = Bun.env.KZ_SDK_TARBALL;
	const packTempDir = externalTarball
		? undefined
		: await mkdtemp(join(tmpdir(), "keyzori-pack-"));
	const consumerDir = await mkdtemp(join(tmpdir(), "keyzori-consumer-"));

	const seenConsumeKeys = new Set<string>();
	let verifiedClientVersionHeaders = 0;
	const fixtureServer = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(req) {
			const clientVersion = req.headers.get("x-keyzori-client-version");
			if (clientVersion !== rootManifest.version) {
				return Response.json(
					{
						ok: false,
						data: null,
						error: {
							code: "CLIENT_VERSION_UNSUPPORTED",
							message: "Client version is not supported by this server",
							retryable: false,
						},
						meta: { requestId: "req_ver_fail" },
					},
					{ status: 426 },
				);
			}
			verifiedClientVersionHeaders++;
			const url = new URL(req.url);
			const body = (await req.json()) as Record<string, unknown>;
			if (url.pathname === "/validate") {
				if (body.license === "lic_unauthorized") {
					return Response.json(
						{
							ok: false,
							data: null,
							error: {
								code: "UNAUTHORIZED",
								message: "Authentication is required",
								retryable: false,
							},
							meta: { requestId: "req_auth_fail" },
						},
						{ status: 401 },
					);
				}
				const expired = body.license === "lic_expired";
				return Response.json({
					ok: true,
					data: {
						valid: !expired,
						code: expired ? "LICENSE_EXPIRED" : "VALID",
						reason: expired ? "License has expired" : "License is valid",
						evaluatedAt: "2026-12-04T07:00:00.000Z",
						license: null,
					},
					error: null,
					meta: { requestId: "req_val_1" },
				});
			}
			if (url.pathname === "/licenses/consume") {
				const key = req.headers.get("idempotency-key") ?? "";
				const replayed = seenConsumeKeys.has(key);
				seenConsumeKeys.add(key);
				return Response.json({
					ok: true,
					data: {
						id: "33333333-3333-4333-8333-333333333333",
						licenseId: "22222222-2222-4222-8222-222222222222",
						consumedAt: "2026-12-04T07:00:00.000Z",
						replayed,
						entries: [
							{
								counterId: "44444444-4444-4444-8444-444444444444",
								definitionRevision: 1,
								resetGeneration: 0,
								periodId: "lifetime",
								periodStartedAt: null,
								periodEndsAt: null,
								name: "exports",
								delta: "1",
								before: "0",
								after: "1",
								limit: null,
							},
						],
					},
					error: null,
					meta: { requestId: "req_consume_1" },
				});
			}
			return new Response(null, { status: 404 });
		},
	});

	try {
		const tarballPath = externalTarball
			? resolve(externalTarball)
			: join(packTempDir!, `keyzori-${rootManifest.version}.tgz`);

		if (!externalTarball) {
			await runCommand(
				[
					process.execPath,
					"pm",
					"pack",
					"--cwd",
					distDir,
					"--filename",
					tarballPath,
					"--ignore-scripts",
					"--quiet",
				],
				repoRoot,
			);
		}

		const tgzBytes = await Bun.file(tarballPath).bytes();
		const entries = readTarEntries(tgzBytes);
		assertPackedContents(entries, rootManifest.version);

		const localTarball = join(consumerDir, "keyzori.tgz");
		await cp(tarballPath, localTarball);
		await Bun.write(
			join(consumerDir, "package.json"),
			JSON.stringify(
				{
					name: "keyzori-consumer-check",
					private: true,
					type: "module",
					dependencies: {
						keyzori: "file:./keyzori.tgz",
					},
				},
				null,
				"\t",
			),
		);

		await runCommand(
			[process.execPath, "install", "--ignore-scripts"],
			consumerDir,
		);

		const installedModules = await readdir(join(consumerDir, "node_modules"));
		for (const pkg of FORBIDDEN_PACKAGES) {
			assert.ok(
				!installedModules.includes(pkg),
				`Unexpected transitive dependency installed: ${pkg}`,
			);
		}

		const srcDir = join(consumerDir, "src");
		await mkdir(srcDir, { recursive: true });
		await cp(join(fixturesDir, "positive.ts.txt"), join(srcDir, "positive.ts"));

		await Bun.write(
			join(consumerDir, "tsconfig.nodenext.json"),
			JSON.stringify(
				{
					compilerOptions: {
						target: "ESNext",
						module: "NodeNext",
						moduleResolution: "NodeNext",
						strict: true,
						skipLibCheck: false,
						noEmit: true,
						types: [],
					},
					include: ["src/positive.ts"],
				},
				null,
				"\t",
			),
		);
		await runCommand(
			[tscBin, "-p", join(consumerDir, "tsconfig.nodenext.json")],
			consumerDir,
		);

		await Bun.write(
			join(consumerDir, "tsconfig.bundler.json"),
			JSON.stringify(
				{
					compilerOptions: {
						target: "ESNext",
						module: "ESNext",
						moduleResolution: "bundler",
						strict: true,
						skipLibCheck: false,
						noEmit: true,
						types: [],
					},
					include: ["src/positive.ts"],
				},
				null,
				"\t",
			),
		);
		await runCommand(
			[tscBin, "-p", join(consumerDir, "tsconfig.bundler.json")],
			consumerDir,
		);

		const negativeFixtures = [
			"negative-missing-key.ts.txt",
			"negative-numeric-usage.ts.txt",
			"negative-missing-idempotency.ts.txt",
		];
		for (const fixture of negativeFixtures) {
			const name = fixture.replace(/\.txt$/, "");
			const targetFile = join(srcDir, name);
			const configFile = join(consumerDir, `tsconfig.${name}.json`);
			await cp(join(fixturesDir, fixture), targetFile);
			await Bun.write(
				configFile,
				JSON.stringify(
					{
						compilerOptions: {
							target: "ESNext",
							module: "NodeNext",
							moduleResolution: "NodeNext",
							strict: true,
							skipLibCheck: false,
							noEmit: true,
							types: [],
						},
						include: [`src/${name}`],
					},
					null,
					"\t",
				),
			);
			await runCommand([tscBin, "-p", configFile], consumerDir, {
				expectFailure: true,
			});
		}

		const runtimeScript = join(consumerDir, "runtime.mjs");
		await cp(join(fixturesDir, "runtime.mjs.txt"), runtimeScript);
		const fixtureUrl = fixtureServer.url.toString().replace(/\/$/, "");

		await runCommand([process.execPath, runtimeScript], consumerDir, {
			env: { KZ_FIXTURE_URL: fixtureUrl },
		});

		const nodeVersion = await runCommand(["node", "-v"], consumerDir);
		const majorMatch = /^v(\d+)\./.exec(nodeVersion.stdout.trim());
		const major = majorMatch?.[1] ? Number(majorMatch[1]) : 0;
		assert.ok(
			major >= 22,
			`Expected Node 22+ (Node 24 in CI), got ${nodeVersion.stdout.trim()}`,
		);
		await runCommand(["node", runtimeScript], consumerDir, {
			env: { KZ_FIXTURE_URL: fixtureUrl },
		});

		assert.ok(
			verifiedClientVersionHeaders >= 10,
			`Expected at least 10 verified X-Keyzori-Client-Version headers across Bun and Node runs, got ${verifiedClientVersionHeaders}`,
		);

		console.log(
			`Verified packed keyzori@${rootManifest.version} on Bun and Node ${nodeVersion.stdout.trim()} (${verifiedClientVersionHeaders} X-Keyzori-Client-Version headers verified)`,
		);
	} finally {
		fixtureServer.stop(true);
		await rm(consumerDir, { recursive: true, force: true });
		if (packTempDir) {
			await rm(packTempDir, { recursive: true, force: true });
		}
	}
}

await main();
