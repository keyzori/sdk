import type {
	ConsumptionReceipt,
	ErrorCode,
	UsageEntry,
	ValidationCode,
	ValidationDecision,
} from "./types";
import { SDK_VERSION } from "./version";

const REQUEST_TIMEOUT_MS = 5000;

export const DECIMAL_PATTERN = /^(0|[1-9][0-9]{0,14})(\.[0-9]{1,6})?$/;

const VALIDATION_CODES: Record<ValidationCode, true> = {
	VALID: true,
	LICENSE_INVALID: true,
	LICENSE_DISABLED: true,
	LICENSE_EXPIRED: true,
	USER_NOT_ALLOWED: true,
	USER_DISABLED: true,
	GROUP_NOT_ALLOWED: true,
	GROUP_DISABLED: true,
	IP_BLOCKED: true,
	IP_NOT_ALLOWED: true,
	IP_NOT_REGISTERED: true,
	HARDWARE_ID_REQUIRED: true,
	DEVICE_NOT_REGISTERED: true,
};

const ERROR_MESSAGES: Record<ErrorCode, string> = {
	INVALID_REQUEST: "Request validation failed",
	CLIENT_VERSION_REQUIRED: "X-Keyzori-Client-Version header is required",
	USER_ID_REQUIRED: "User ID is required",
	GROUP_ID_REQUIRED: "Group ID is required",
	HARDWARE_ID_REQUIRED: "Hardware ID is required",
	INVALID_USAGE_METER: "Usage meter is invalid",
	IDEMPOTENCY_KEY_REUSED: "Idempotency key was used for a different request",
	UNAUTHORIZED: "Authentication is required",
	FORBIDDEN: "Access is forbidden",
	NOT_FOUND: "Resource was not found",
	CONFLICT: "Operation conflicts with current state",
	CURSOR_EXPIRED: "Event cursor is no longer available",
	SECRET_ALREADY_ISSUED: "Credential was already issued",
	BULK_OPERATION_FAILED: "Bulk operation failed",
	PAYLOAD_TOO_LARGE: "Request body is too large",
	UNSUPPORTED_MEDIA_TYPE: "Content-Type must be application/json",
	CLIENT_VERSION_UNSUPPORTED: "Client version is not supported by this server",
	RATE_LIMITED: "Rate limit exceeded",
	SERVICE_UNAVAILABLE: "Required service is unavailable",
	INTERNAL_ERROR: "Internal server error",
};

/** Internal error type so KeyzoriClient remains the sole runtime export. */
export class KeyzoriError extends Error {
	readonly code: string;
	readonly status: number | null;
	readonly retryable: boolean;
	readonly requestId: string | null;

	constructor(
		message: string,
		options: {
			code: string;
			status: number | null;
			retryable: boolean;
			requestId?: string | null;
		},
	) {
		super(message);
		this.name = "KeyzoriError";
		this.code = options.code;
		this.status = options.status;
		this.retryable = options.retryable;
		this.requestId = options.requestId ?? null;
	}
}

export function isPlainObject(
	value: unknown,
): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export function assertHeaderSafeString(
	value: unknown,
	label: string,
	allowSpaces = false,
): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new KeyzoriError(`${label} must be a non-empty string`, {
			code: "INVALID_CONFIGURATION",
			status: null,
			retryable: false,
		});
	}
	if (value.trim().length === 0 || value.trim() !== value) {
		throw new KeyzoriError(
			`${label} must not contain leading or trailing whitespace`,
			{
				code: "INVALID_CONFIGURATION",
				status: null,
				retryable: false,
			},
		);
	}
	const pattern = allowSpaces ? /[^\x20-\x7e]/ : /[^\x21-\x7e]/;
	if (pattern.test(value)) {
		throw new KeyzoriError(`${label} contains invalid header characters`, {
			code: "INVALID_CONFIGURATION",
			status: null,
			retryable: false,
		});
	}
	return value;
}

export function normalizeBaseUrl(raw: unknown): URL {
	if (typeof raw !== "string" || raw.trim().length === 0) {
		throw new KeyzoriError("baseUrl must be a non-empty string", {
			code: "INVALID_CONFIGURATION",
			status: null,
			retryable: false,
		});
	}
	if (raw.includes("?") || raw.includes("#")) {
		throw new KeyzoriError(
			"baseUrl must not include a query string or fragment",
			{
				code: "INVALID_CONFIGURATION",
				status: null,
				retryable: false,
			},
		);
	}
	let parsed: URL;
	try {
		parsed = new URL(raw);
	} catch {
		throw new KeyzoriError(
			"baseUrl must be a valid absolute http or https URL",
			{
				code: "INVALID_CONFIGURATION",
				status: null,
				retryable: false,
			},
		);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new KeyzoriError("baseUrl must use http or https", {
			code: "INVALID_CONFIGURATION",
			status: null,
			retryable: false,
		});
	}
	if (parsed.hostname.length === 0) {
		throw new KeyzoriError("baseUrl must include a hostname", {
			code: "INVALID_CONFIGURATION",
			status: null,
			retryable: false,
		});
	}
	const afterScheme = raw.slice(parsed.protocol.length + 2);
	const authority = afterScheme.split("/")[0] ?? "";
	if (
		parsed.username !== "" ||
		parsed.password !== "" ||
		authority.includes("@")
	) {
		throw new KeyzoriError("baseUrl must not contain embedded credentials", {
			code: "INVALID_CONFIGURATION",
			status: null,
			retryable: false,
		});
	}
	if (parsed.search !== "" || parsed.hash !== "") {
		throw new KeyzoriError(
			"baseUrl must not include a query string or fragment",
			{
				code: "INVALID_CONFIGURATION",
				status: null,
				retryable: false,
			},
		);
	}
	const normalized = new URL(parsed.toString());
	if (!normalized.pathname.endsWith("/")) {
		normalized.pathname = `${normalized.pathname}/`;
	}
	return normalized;
}

function isRedirectFailure(error: unknown): boolean {
	let current: unknown = error;
	for (let depth = 0; depth < 4 && current !== undefined; depth++) {
		if (current instanceof Error) {
			if (/redirect/i.test(current.message) || /redirect/i.test(current.name)) {
				return true;
			}
			current = "cause" in current ? current.cause : undefined;
		} else {
			break;
		}
	}
	return false;
}

export async function postJson(options: {
	url: string;
	apiKey: string;
	body: unknown;
	headers?: Record<string, string>;
}): Promise<{ status: number; text: string }> {
	const controller = new AbortController();
	let timedOut = false;
	let timer: ReturnType<typeof setTimeout> | undefined;

	const timeoutPromise = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			timedOut = true;
			controller.abort();
			reject(
				new KeyzoriError("Keyzori request timed out", {
					code: "TIMEOUT",
					status: null,
					retryable: true,
				}),
			);
		}, REQUEST_TIMEOUT_MS);
	});
	void timeoutPromise.catch(() => undefined);

	try {
		const headers = new Headers({
			Authorization: `Bearer ${options.apiKey}`,
			"Content-Type": "application/json",
			Accept: "application/json",
			"X-Keyzori-Client-Version": SDK_VERSION,
		});
		if (options.headers) {
			for (const [key, value] of Object.entries(options.headers)) {
				headers.set(key, value);
			}
		}

		const response = await Promise.race([
			fetch(options.url, {
				method: "POST",
				headers,
				body: JSON.stringify(options.body),
				redirect: "error",
				signal: controller.signal,
			}),
			timeoutPromise,
		]);

		const text = await Promise.race([response.text(), timeoutPromise]);
		return { status: response.status, text };
	} catch (error) {
		if (error instanceof KeyzoriError) throw error;
		if (timedOut || controller.signal.aborted) {
			throw new KeyzoriError("Keyzori request timed out", {
				code: "TIMEOUT",
				status: null,
				retryable: true,
			});
		}
		if (isRedirectFailure(error)) {
			throw new KeyzoriError(
				"Keyzori request failed due to a refused redirect",
				{
					code: "REDIRECT_REFUSED",
					status: null,
					retryable: false,
				},
			);
		}
		throw new KeyzoriError("Keyzori request failed due to a network error", {
			code: "NETWORK_ERROR",
			status: null,
			retryable: true,
		});
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function sanitiseRequestId(value: unknown): string | null {
	if (typeof value !== "string" || value.length === 0 || value.length > 128) {
		return null;
	}
	if (/[^\x21-\x7e]/.test(value)) {
		return null;
	}
	return value;
}

export function decodeEnvelope(
	raw: string,
	status: number,
): { data: unknown; requestId: string } {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		if (status >= 400) {
			throw new KeyzoriError(`Keyzori request failed with HTTP ${status}`, {
				code: "HTTP_ERROR",
				status,
				retryable: status === 429 || status === 503,
			});
		}
		throw new KeyzoriError("Keyzori returned malformed JSON", {
			code: "INVALID_RESPONSE",
			status,
			retryable: false,
		});
	}

	if (!isPlainObject(parsed)) {
		throw new KeyzoriError("Keyzori returned an invalid response envelope", {
			code: status >= 400 ? "HTTP_ERROR" : "INVALID_RESPONSE",
			status,
			retryable: status === 429 || status === 503,
		});
	}

	const meta = parsed.meta;
	const requestId = isPlainObject(meta)
		? sanitiseRequestId(meta.requestId)
		: null;

	if (parsed.ok === false) {
		if (
			status >= 400 &&
			status < 600 &&
			parsed.data === null &&
			isPlainObject(parsed.error) &&
			typeof parsed.error.code === "string" &&
			Object.hasOwn(ERROR_MESSAGES, parsed.error.code) &&
			typeof parsed.error.message === "string" &&
			typeof parsed.error.retryable === "boolean" &&
			requestId !== null
		) {
			const errorCode = parsed.error.code as ErrorCode;
			throw new KeyzoriError(`${ERROR_MESSAGES[errorCode]} (HTTP ${status})`, {
				code: errorCode,
				status,
				retryable: parsed.error.retryable,
				requestId,
			});
		}
		throw new KeyzoriError(`Keyzori request failed with HTTP ${status}`, {
			code: status >= 400 ? "HTTP_ERROR" : "INVALID_RESPONSE",
			status,
			retryable: status === 429 || status === 503,
			requestId,
		});
	}

	if (status >= 400) {
		throw new KeyzoriError(`Keyzori request failed with HTTP ${status}`, {
			code: "HTTP_ERROR",
			status,
			retryable: status === 429 || status === 503,
			requestId,
		});
	}

	if (
		status < 200 ||
		status >= 300 ||
		parsed.ok !== true ||
		parsed.error !== null ||
		requestId === null
	) {
		throw new KeyzoriError("Keyzori returned an invalid response envelope", {
			code: "INVALID_RESPONSE",
			status,
			retryable: false,
			requestId,
		});
	}

	return { data: parsed.data, requestId };
}

export function parseValidationDecision(
	data: unknown,
	status: number,
	requestId: string,
): ValidationDecision {
	if (!isPlainObject(data)) {
		throw new KeyzoriError("Keyzori returned an invalid validation payload", {
			code: "INVALID_RESPONSE",
			status,
			retryable: false,
			requestId,
		});
	}
	const { valid, code, reason, evaluatedAt, license } = data;
	if (
		typeof valid !== "boolean" ||
		typeof code !== "string" ||
		!Object.hasOwn(VALIDATION_CODES, code) ||
		typeof reason !== "string" ||
		typeof evaluatedAt !== "string" ||
		(license !== null &&
			(!isPlainObject(license) ||
				typeof license.id !== "string" ||
				typeof license.enabled !== "boolean"))
	) {
		throw new KeyzoriError("Keyzori returned an invalid validation payload", {
			code: "INVALID_RESPONSE",
			status,
			retryable: false,
			requestId,
		});
	}
	const validCode = code as ValidationCode;
	if ((valid && validCode !== "VALID") || (!valid && validCode === "VALID")) {
		throw new KeyzoriError(
			"Keyzori returned an inconsistent validation decision",
			{
				code: "INVALID_RESPONSE",
				status,
				retryable: false,
				requestId,
			},
		);
	}
	return {
		valid,
		code: validCode,
	};
}

function parseUsageEntry(
	raw: unknown,
	status: number,
	requestId: string,
): UsageEntry {
	if (!isPlainObject(raw)) {
		throw new KeyzoriError("Keyzori returned an invalid usage entry", {
			code: "INVALID_RESPONSE",
			status,
			retryable: false,
			requestId,
		});
	}
	const {
		counterId,
		definitionRevision,
		resetGeneration,
		periodId,
		periodStartedAt,
		periodEndsAt,
		name,
		delta,
		before,
		after,
		limit,
	} = raw;
	if (
		typeof counterId !== "string" ||
		counterId.length === 0 ||
		typeof definitionRevision !== "number" ||
		!Number.isInteger(definitionRevision) ||
		definitionRevision < 1 ||
		typeof resetGeneration !== "number" ||
		!Number.isInteger(resetGeneration) ||
		resetGeneration < 0 ||
		typeof periodId !== "string" ||
		(periodStartedAt !== null && typeof periodStartedAt !== "string") ||
		(periodEndsAt !== null && typeof periodEndsAt !== "string") ||
		typeof name !== "string" ||
		name.length === 0 ||
		typeof delta !== "string" ||
		!DECIMAL_PATTERN.test(delta) ||
		typeof before !== "string" ||
		!DECIMAL_PATTERN.test(before) ||
		typeof after !== "string" ||
		!DECIMAL_PATTERN.test(after) ||
		(limit !== null &&
			(typeof limit !== "string" || !DECIMAL_PATTERN.test(limit)))
	) {
		throw new KeyzoriError("Keyzori returned an invalid usage entry", {
			code: "INVALID_RESPONSE",
			status,
			retryable: false,
			requestId,
		});
	}
	return {
		counterId,
		definitionRevision,
		resetGeneration,
		periodId,
		periodStartedAt,
		periodEndsAt,
		name,
		delta,
		before,
		after,
		limit,
	};
}

export function parseConsumptionReceipt(
	data: unknown,
	status: number,
	requestId: string,
): ConsumptionReceipt {
	if (!isPlainObject(data)) {
		throw new KeyzoriError("Keyzori returned an invalid consumption receipt", {
			code: "INVALID_RESPONSE",
			status,
			retryable: false,
			requestId,
		});
	}
	const { id, licenseId, consumedAt, replayed, entries } = data;
	if (
		typeof id !== "string" ||
		id.length === 0 ||
		typeof licenseId !== "string" ||
		licenseId.length === 0 ||
		typeof consumedAt !== "string" ||
		consumedAt.length === 0 ||
		typeof replayed !== "boolean" ||
		!Array.isArray(entries)
	) {
		throw new KeyzoriError("Keyzori returned an invalid consumption receipt", {
			code: "INVALID_RESPONSE",
			status,
			retryable: false,
			requestId,
		});
	}
	return {
		id,
		licenseId,
		consumedAt,
		replayed,
		entries: entries.map((entry) => parseUsageEntry(entry, status, requestId)),
	};
}
