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
