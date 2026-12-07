import { error } from '@sveltejs/kit';

/** Parse a JSON object request body, turning malformed or non-object input into a 400 instead of a 500. */
export async function readJson<T = Record<string, unknown>>(request: Request): Promise<T> {
	let parsed: unknown;
	try {
		parsed = await request.json();
	} catch {
		throw error(400, 'Request body must be valid JSON');
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw error(400, 'Request body must be a JSON object');
	}
	return parsed as T;
}

/** True when `value` is a non-empty string. */
export function isNonEmptyString(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0;
}

/**
 * Validate an optional string field. Throws 400 when present with a non-string
 * type (or null unless `allowNull` is true).
 */
export function optionalString(value: unknown, field: string, allowNull?: false): string | undefined;
export function optionalString(value: unknown, field: string, allowNull: true): string | null | undefined;
export function optionalString(
	value: unknown,
	field: string,
	allowNull = false
): string | null | undefined {
	if (value === undefined) return undefined;
	if (value === null) {
		if (allowNull) return null;
		throw error(400, `${field} must be a string`);
	}
	if (typeof value !== 'string') {
		throw error(400, `${field} must be a string`);
	}
	return value;
}

/** True when `value` is a positive safe integer (e.g. a SQLite row ID). */
export function isPositiveInt(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
