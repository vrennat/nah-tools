import { json, error } from '@sveltejs/kit';
import { isNonEmptyString, readJson } from '$server/http';
import type { RequestHandler } from './$types';
import { getDB, getKV, getRedirect, reportLink, invalidateRedirectCache } from '$server/db';
import { checkRateLimit } from '$server/safety';
import { reporterKey } from '$server/creation-limits';

export const POST: RequestHandler = async ({ request, platform }) => {
	const db = getDB(platform);

	const body = await readJson(request);
	const { short_code, reason } = body;

	if (!isNonEmptyString(short_code)) {
		throw error(400, 'short_code is required');
	}
	if (!isNonEmptyString(reason)) {
		throw error(400, 'reason is required');
	}

	// Rate-limit valid requests before touching the database
	const ip = request.headers.get('cf-connecting-ip') || 'unknown';
	if (!checkRateLimit(`report:${ip}`)) {
		throw error(429, 'Rate limit exceeded. Try again later.');
	}

	const redirect = await getRedirect(db, short_code);
	if (!redirect) {
		throw error(404, 'Link not found');
	}

	// Store a salted hash of the reporter's network, never the IP itself. It
	// still limits each network to one open report per link.
	const kv = getKV(platform);
	await reportLink(db, redirect.short_code, reason, await reporterKey(kv, request.headers.get('cf-connecting-ip')));

	// Invalidate KV in case the report triggered auto-deactivation
	await invalidateRedirectCache(kv, db, redirect.short_code);

	return json({ success: true });
};
