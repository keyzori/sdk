export const decimalPattern = "^(0|[1-9][0-9]{0,14})(\\.[0-9]{1,6})?$";

export type MeterSchedule = {
	interval: "day" | "week" | "month" | "year";
	time?: string;
	timezone?: string;
	dayOfWeek?: number;
	day?: number;
	month?: number;
	anchorAt?: string;
};

export type MeterView = {
	counterId: string;
	definitionRevision: number;
	resetGeneration: number;
	periodId: string;
	periodStartedAt: string | null;
	periodEndsAt: string | null;
	name: string;
	value: string;
	limit: string | null;
	numericMode: "integer" | "decimal";
	precision: number;
	startsAt: string | null;
	schedule: MeterSchedule | null;
	nextResetAt: string | null;
	lastScheduledResetAt: string | null;
	lastResetAt: string | null;
};

export type UsageEntry = {
	counterId: string;
	definitionRevision: number;
	resetGeneration: number;
	periodId: string;
	periodStartedAt: string | null;
	periodEndsAt: string | null;
	name: string;
	delta: string;
	before: string;
	after: string;
	limit: string | null;
};

export type ConsumeRequest = {
	licenseId: string;
	expectedGroupId?: string | null;
	hardwareId?: string;
	usage: Record<string, string>;
};

export type ConsumeInput = ConsumeRequest & { idempotencyKey: string };

export type ConsumptionReceipt = {
	id: string;
	licenseId: string;
	consumedAt: string;
	replayed: boolean;
	entries: UsageEntry[];
};

export type HistoricalConsumptionReceipt = {
	id: string;
	licenseId: string;
	consumedAt: string;
	historical: true;
	outcome: "accepted";
	entries: UsageEntry[];
};
