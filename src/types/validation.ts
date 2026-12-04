import type { ApiResponse, KeyFormat } from "./http";
import type { Metadata } from "./metadata";
import type { MeterView } from "./usage";

export const validationCodes = {
	VALID: "License is valid",
	LICENSE_INVALID: "License key is invalid",
	LICENSE_DISABLED: "License is disabled",
	LICENSE_EXPIRED: "License has expired",
	USER_NOT_ALLOWED: "User does not match this license",
	USER_DISABLED: "User is disabled",
	GROUP_NOT_ALLOWED: "Group does not match this license",
	GROUP_DISABLED: "Group is disabled",
	IP_BLOCKED: "Request IP is blocked",
	IP_NOT_ALLOWED: "Request IP is not allowed",
	IP_NOT_REGISTERED: "Request IP must be registered before validation",
	HARDWARE_ID_REQUIRED: "Hardware ID is required",
	DEVICE_NOT_REGISTERED: "Device must be registered before validation",
} as const;

export type ValidationCode = keyof typeof validationCodes;

export type ValidationGroup = {
	id: string;
	name: string;
	enabled: boolean;
	metadata: Metadata;
	createdAt: string;
	updatedAt: string;
	disabledReason: string | null;
	createdBy: string;
	updatedBy: string;
	keyFormat: KeyFormat | null;
};

export type ValidationUser = {
	id: string;
	name: string;
	enabled: boolean;
	metadata: Metadata;
	createdAt: string;
	updatedAt: string;
	disabledReason: string | null;
	createdBy: string;
	updatedBy: string;
};

export type ValidationLicense = {
	id: string;
	enabled: boolean;
	userId: string | null;
	groupId: string | null;
	expiresAt: string | null;
	deviceLimit: number | null;
	ipLimit: number | null;
	metadata: Metadata;
	meters: MeterView[];
	createdAt: string;
	updatedAt: string;
	disabledReason: string | null;
	keyFormat: KeyFormat;
	createdBy: string;
	updatedBy: string;
	group: ValidationGroup | null;
	user: ValidationUser | null;
};

export type ValidationRequest = {
	license: string;
	expectedGroupId?: string | null;
	userId?: string;
	hardwareId?: string;
};

export type ValidationContext = Omit<ValidationRequest, "license">;

export type ValidationData = {
	valid: boolean;
	code: ValidationCode;
	reason: string;
	evaluatedAt: string;
	license: ValidationLicense | null;
};

export type ValidationDecision = Pick<ValidationData, "valid" | "code">;

export type ValidationResponse = ApiResponse<ValidationData>;
