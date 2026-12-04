import type {
	ConsumeInput,
	ConsumeRequest,
	ConsumptionReceipt,
	ValidationContext,
	ValidationDecision,
	ValidationRequest,
} from "./types";
import {
	assertHeaderSafeString,
	DECIMAL_PATTERN,
	decodeEnvelope,
	isPlainObject,
	KeyzoriError,
	normalizeBaseUrl,
	parseConsumptionReceipt,
	parseValidationDecision,
	postJson,
} from "./http";

export type KeyzoriClientOptions = {
	baseUrl: string;
	apiKey: string;
};

/** Backend client for Keyzori licence validation and metered consumption. */
export class KeyzoriClient {
	readonly #baseUrl: URL;
	readonly #apiKey: string;

	constructor(options: KeyzoriClientOptions) {
		if (!isPlainObject(options)) {
			throw new KeyzoriError("KeyzoriClient options must be an object", {
				code: "INVALID_CONFIGURATION",
				status: null,
				retryable: false,
			});
		}
		this.#baseUrl = normalizeBaseUrl(options.baseUrl);
		this.#apiKey = assertHeaderSafeString(options.apiKey, "apiKey");
	}

	/** Validate a licence credential without consuming any usage counters. */
	async validate(
		licence: string,
		context?: ValidationContext,
	): Promise<ValidationDecision> {
		if (typeof licence !== "string" || licence.length === 0) {
			throw new KeyzoriError("Licence must be a non-empty string", {
				code: "INVALID_INPUT",
				status: null,
				retryable: false,
			});
		}
		const payload: ValidationRequest = { license: licence };
		if (context !== undefined) {
			if (!isPlainObject(context)) {
				throw new KeyzoriError("Validation context must be an object", {
					code: "INVALID_INPUT",
					status: null,
					retryable: false,
				});
			}
			if (context.expectedGroupId !== undefined) {
				if (
					context.expectedGroupId !== null &&
					typeof context.expectedGroupId !== "string"
				) {
					throw new KeyzoriError(
						"Validation expectedGroupId must be a string or null",
						{
							code: "INVALID_INPUT",
							status: null,
							retryable: false,
						},
					);
				}
				payload.expectedGroupId = context.expectedGroupId;
			}
			if (context.userId !== undefined) {
				if (typeof context.userId !== "string") {
					throw new KeyzoriError("Validation userId must be a string", {
						code: "INVALID_INPUT",
						status: null,
						retryable: false,
					});
				}
				payload.userId = context.userId;
			}
			if (context.hardwareId !== undefined) {
				if (typeof context.hardwareId !== "string") {
					throw new KeyzoriError("Validation hardwareId must be a string", {
						code: "INVALID_INPUT",
						status: null,
						retryable: false,
					});
				}
				payload.hardwareId = context.hardwareId;
			}
		}

		const { status, text } = await postJson({
			url: new URL("validate", this.#baseUrl).toString(),
			apiKey: this.#apiKey,
			body: payload,
		});
		const { data, requestId } = decodeEnvelope(text, status);
		return parseValidationDecision(data, status, requestId);
	}

	/** Atomically consume named usage counters with an explicit idempotency key. */
	async consume(input: ConsumeInput): Promise<ConsumptionReceipt> {
		if (!isPlainObject(input)) {
			throw new KeyzoriError("Consume input must be an object", {
				code: "INVALID_INPUT",
				status: null,
				retryable: false,
			});
		}
		const idempotencyKey = assertHeaderSafeString(
			input.idempotencyKey,
			"idempotencyKey",
			true,
		);
		if (typeof input.licenseId !== "string" || input.licenseId.length === 0) {
			throw new KeyzoriError("licenseId must be a non-empty string", {
				code: "INVALID_INPUT",
				status: null,
				retryable: false,
			});
		}
		if (!isPlainObject(input.usage)) {
			throw new KeyzoriError("usage must be an object of decimal strings", {
				code: "INVALID_INPUT",
				status: null,
				retryable: false,
			});
		}
		const entries = Object.entries(input.usage);
		if (entries.length === 0) {
			throw new KeyzoriError("usage must include at least one meter", {
				code: "INVALID_INPUT",
				status: null,
				retryable: false,
			});
		}
		const usage: Record<string, string> = {};
		for (const [meter, amount] of entries) {
			if (typeof amount !== "string" || !DECIMAL_PATTERN.test(amount)) {
				throw new KeyzoriError("usage amounts must be valid decimal strings", {
					code: "INVALID_INPUT",
					status: null,
					retryable: false,
				});
			}
			usage[meter] = amount;
		}

		const payload: ConsumeRequest = {
			licenseId: input.licenseId,
			usage,
		};
		if (input.expectedGroupId !== undefined) {
			if (
				input.expectedGroupId !== null &&
				typeof input.expectedGroupId !== "string"
			) {
				throw new KeyzoriError(
					"Consume expectedGroupId must be a string or null",
					{
						code: "INVALID_INPUT",
						status: null,
						retryable: false,
					},
				);
			}
			payload.expectedGroupId = input.expectedGroupId;
		}
		if (input.hardwareId !== undefined) {
			if (typeof input.hardwareId !== "string") {
				throw new KeyzoriError("Consume hardwareId must be a string", {
					code: "INVALID_INPUT",
					status: null,
					retryable: false,
				});
			}
			payload.hardwareId = input.hardwareId;
		}

		const { status, text } = await postJson({
			url: new URL("licenses/consume", this.#baseUrl).toString(),
			apiKey: this.#apiKey,
			headers: { "Idempotency-Key": idempotencyKey },
			body: payload,
		});
		const { data, requestId } = decodeEnvelope(text, status);
		return parseConsumptionReceipt(data, status, requestId);
	}
}
