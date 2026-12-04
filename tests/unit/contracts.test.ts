import { describe, expect, test } from "bun:test";
import {
	parseSha256Sums,
	sha256Hex,
	validateSourceManifest,
	verifyOpenApiSha256,
} from "../../scripts/sync-openapi";
import type {
	ApiErrorPayload,
	ConsumeRequest,
	ConsumptionReceipt,
	HistoricalConsumptionReceipt,
	Metadata,
	MetadataValue,
	ResponseMeta,
	ValidationData,
	ValidationRequest,
	components,
	paths,
} from "../../src/types";

type IsAssignable<From, To> = [From] extends [To] ? true : false;
type AssertBidirectional<A, B> = [IsAssignable<A, B>, IsAssignable<B, A>];

type GeneratedValidateRequest = NonNullable<
	paths["/validate"]["post"]["requestBody"]
>["content"]["application/json"];
type GeneratedValidateData =
	paths["/validate"]["post"]["responses"][200]["content"]["application/json"]["data"];
type GeneratedConsumeRequest = NonNullable<
	paths["/licenses/consume"]["post"]["requestBody"]
>["content"]["application/json"];
type GeneratedConsumptionReceipt =
	paths["/licenses/consume"]["post"]["responses"][200]["content"]["application/json"]["data"];
type GeneratedHistoricalReceipt =
	paths["/usage/operations/{id}"]["get"]["responses"][200]["content"]["application/json"]["data"];
type GeneratedApiError = components["schemas"]["ApiError"];

// Compile-time bidirectional assignability proofs between handcrafted public types and generated OpenAPI types.
type _ValidateRequestContract = AssertBidirectional<
	ValidationRequest,
	GeneratedValidateRequest
>;
type _ValidateDataContract = AssertBidirectional<
	ValidationData,
	GeneratedValidateData
>;
type _ConsumeRequestContract = AssertBidirectional<
	ConsumeRequest,
	GeneratedConsumeRequest
>;
type _ConsumptionReceiptContract = AssertBidirectional<
	ConsumptionReceipt,
	GeneratedConsumptionReceipt
>;
type _HistoricalReceiptContract = AssertBidirectional<
	HistoricalConsumptionReceipt,
	GeneratedHistoricalReceipt
>;
type _MetadataContract = AssertBidirectional<
	Metadata,
	components["schemas"]["Metadata"]
>;
type _MetadataValueContract = AssertBidirectional<
	MetadataValue,
	components["schemas"]["MetadataValue"]
>;
type _ApiErrorPayloadContract = AssertBidirectional<
	ApiErrorPayload,
	GeneratedApiError["error"]
>;
type _ResponseMetaContract = AssertBidirectional<
	ResponseMeta,
	GeneratedApiError["meta"]
>;

const _proofs: [
	_ValidateRequestContract,
	_ValidateDataContract,
	_ConsumeRequestContract,
	_ConsumptionReceiptContract,
	_HistoricalReceiptContract,
	_MetadataContract,
	_MetadataValueContract,
	_ApiErrorPayloadContract,
	_ResponseMetaContract,
] = [
	[true, true],
	[true, true],
	[true, true],
	[true, true],
	[true, true],
	[true, true],
	[true, true],
	[true, true],
	[true, true],
];

describe("OpenAPI contracts and sync verification", () => {
	test("retains compile-time bidirectional contract proofs", () => {
		expect(_proofs).toHaveLength(9);
	});

	test("verifies openapi.json SHA-256 against SHA256SUMS and rejects mismatches", () => {
		const specBytes = new TextEncoder().encode('{"openapi":"3.1.0"}\n');
		const validDigest = sha256Hex(specBytes);
		const sumsText = [
			`${"a".repeat(64)}  LICENSE`,
			`${validDigest}  openapi.json`,
		].join("\n");

		expect(parseSha256Sums(sumsText).get("openapi.json")).toBe(validDigest);
		expect(verifyOpenApiSha256(specBytes, sumsText)).toBe(validDigest);

		const wrongDigest = "0".repeat(64);
		expect(() =>
			verifyOpenApiSha256(specBytes, `${wrongDigest}  openapi.json\n`),
		).toThrow(/SHA-256 mismatch/);

		expect(() =>
			verifyOpenApiSha256(specBytes, `${validDigest}  other.json\n`),
		).toThrow(/does not contain an entry for openapi\.json/);

		expect(() => parseSha256Sums(`${validDigest}  ../openapi.json\n`)).toThrow(
			/Unsafe asset name/,
		);
	});

	test("rejects local OpenAPI source manifests and invalid tags on spec:check", () => {
		const validSha = "f".repeat(64);

		expect(() =>
			validateSourceManifest({ source: "local", sha256: validSha }, validSha),
		).toThrow(/Refusing local OpenAPI source/);

		expect(() =>
			validateSourceManifest(
				{
					repository: "keyzori/Keyzori",
					tag: "v2.0.0",
					sha256: validSha,
				},
				validSha,
			),
		).toThrow(/valid v3 release tag/);

		expect(() =>
			validateSourceManifest(
				{
					repository: "keyzori/Keyzori",
					tag: "v3.0.0-beta.4",
					sha256: validSha,
				},
				"0".repeat(64),
			),
		).toThrow(/SHA-256 mismatch/);

		expect(
			validateSourceManifest(
				{
					repository: "keyzori/Keyzori",
					tag: "v3.0.0-beta.4",
					sha256: validSha,
				},
				validSha,
			),
		).toEqual({
			repository: "keyzori/Keyzori",
			tag: "v3.0.0-beta.4",
			sha256: validSha,
		});

		expect(
			validateSourceManifest(
				{
					repository: "keyzori/Keyzori",
					tag: "v3.0.0-beta.4",
					sha256: validSha,
					bootstrap: true,
				},
				validSha,
			),
		).toEqual({
			repository: "keyzori/Keyzori",
			tag: "v3.0.0-beta.4",
			sha256: validSha,
			bootstrap: true,
		});
	});
});
