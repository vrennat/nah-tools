/**
 * D1 Database Helpers
 * Query helpers for dynamic QR code CRUD
 */

import { error } from '@sveltejs/kit';
import type { DynamicCode, ClickLog, ClickStats, UTMParams } from '$qr/types';
import { verifyPassphrase } from '$server/auth';
import { withPassphraseLimit, type LimitEvent } from '$server/passphrase-limit';

/** Extract and validate the D1 database binding */
export function getDB(platform: App.Platform | undefined): D1Database {
	const db = platform?.env?.DB;
	if (!db) throw error(500, 'Database not available');
	return db;
}

/** Extract the KV namespace binding */
export function getKV(platform: App.Platform | undefined): KVNamespace {
	const kv = platform?.env?.KV;
	if (!kv) throw error(500, 'KV not available');
	return kv;
}

/**
 * Invalidate KV cache for a redirect by its canonical short_code only
 * (`redirect:<short_code>`). Requires deploying `redirect-worker` before the
 * main app (matching docs/handoff-2026-11-13.md) so the worker never reads
 * alias keys and alias writes/deletes can never collide with another row's
 * canonical short_code.
 */
export async function invalidateRedirectCache(
	kv: KVNamespace,
	db: D1Database,
	shortCode: string
): Promise<void> {
	const row = await db
		.prepare('SELECT short_code FROM redirects WHERE short_code = ?')
		.bind(shortCode)
		.first<{ short_code: string }>();

	if (!row) return;
	await kv.delete(`redirect:${row.short_code}`);
}

/** Look up a redirect and verify the passphrase (throttled on canonical short_code), or throw */
export async function authenticateRedirect(
	db: D1Database,
	shortCode: string,
	passphrase: string,
	event?: LimitEvent
): Promise<DynamicCode> {
	let redirect: DynamicCode | null;
	try {
		redirect = await getRedirect(db, shortCode);
	} catch {
		console.error(JSON.stringify({ event: 'auth_lookup_error', reason: 'redirect_read_failed' }));
		throw error(503, 'Authentication temporarily unavailable. Please try again later.');
	}
	if (!redirect) throw error(404, 'Dynamic code not found');
	return withPassphraseLimit(event, `redirect:${redirect.short_code}`, async () => {
		const valid = await verifyPassphrase(passphrase, redirect.passphrase_hash);
		if (!valid) throw error(403, 'Invalid passphrase');
		return redirect;
	});
}

/** Generate an 8-char alphanumeric short code */
export function generateShortCode(): string {
	return crypto.randomUUID().replace(/-/g, '').slice(0, 8);
}

/** Validate a destination URL */
export function isValidURL(url: string): boolean {
	try {
		const parsed = new URL(url);
		// Block dangerous schemes
		const blocked = ['javascript:', 'data:', 'file:', 'vbscript:'];
		if (blocked.some((s) => parsed.protocol === s)) return false;
		// Must be http or https
		return parsed.protocol === 'http:' || parsed.protocol === 'https:';
	} catch {
		return false;
	}
}

/** Create a new dynamic redirect */
export async function createRedirect(
	db: D1Database,
	shortCode: string,
	destinationUrl: string,
	passphraseHash: string,
	label?: string
): Promise<DynamicCode> {
	const result = await db
		.prepare(
			`INSERT INTO redirects (short_code, destination_url, passphrase_hash, label)
			 VALUES (?, ?, ?, ?)
			 RETURNING *`
		)
		.bind(shortCode, destinationUrl, passphraseHash, label ?? null)
		.first<DynamicCode>();

	if (!result) throw new Error('Failed to create redirect');
	return result;
}

/** Look up a dynamic code by short_code OR custom_alias (`short_code` always takes precedence) */
export async function getRedirect(db: D1Database, shortCode: string): Promise<DynamicCode | null> {
	return db
		.prepare(
			`SELECT * FROM redirects
			 WHERE short_code = ? OR custom_alias = ?
			 ORDER BY CASE WHEN short_code = ? THEN 0 ELSE 1 END
			 LIMIT 1`
		)
		.bind(shortCode, shortCode, shortCode)
		.first<DynamicCode>();
}

/**
 * Update the destination URL for the authenticated row's canonical short_code
 * only while it has not been flagged and its stored UTM fields still match the
 * snapshot judged by the spam gate. Returns false if the row was concurrently
 * flagged, had its UTM parameters modified, or was removed.
 */
export async function updateRedirect(
	db: D1Database,
	shortCode: string,
	destinationUrl: string,
	expectedUtm?: UTMParams
): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE redirects SET destination_url = ?, updated_at = datetime('now')
			 WHERE short_code = ?
			   AND (disabled_reason IS NULL OR disabled_reason != 'destination_flagged')
			   AND utm_source IS ? AND utm_medium IS ? AND utm_campaign IS ? AND utm_term IS ? AND utm_content IS ?`
		)
		.bind(
			destinationUrl,
			shortCode,
			expectedUtm?.source ?? null,
			expectedUtm?.medium ?? null,
			expectedUtm?.campaign ?? null,
			expectedUtm?.term ?? null,
			expectedUtm?.content ?? null
		)
		.run();
	return (res.meta?.changes ?? 0) > 0;
}

/** Deactivate (soft delete) a dynamic code by its canonical short_code */
export async function deactivateRedirect(db: D1Database, shortCode: string): Promise<void> {
	await db
		.prepare(
			`UPDATE redirects SET is_active = 0, updated_at = datetime('now')
			 WHERE short_code = ?`
		)
		.bind(shortCode)
		.run();
}

/** Create a short link with optional passphrase, alias, UTM params */
export async function createLink(
	db: D1Database,
	shortCode: string,
	destinationUrl: string,
	passphraseHash: string, // '' for anonymous
	options?: {
		label?: string;
		customAlias?: string;
		expiresAt?: string;
		utm?: UTMParams;
	}
): Promise<DynamicCode> {
	try {
		const result = await db
			.prepare(
				`INSERT INTO redirects (short_code, destination_url, passphrase_hash, label, source, custom_alias, expires_at, utm_source, utm_medium, utm_campaign, utm_term, utm_content)
			 VALUES (?, ?, ?, ?, 'link', ?, ?, ?, ?, ?, ?, ?)
			 RETURNING *`
			)
			.bind(
				shortCode,
				destinationUrl,
				passphraseHash,
				options?.label ?? null,
				options?.customAlias ?? null,
				options?.expiresAt ?? null,
				options?.utm?.source ?? null,
				options?.utm?.medium ?? null,
				options?.utm?.campaign ?? null,
				options?.utm?.term ?? null,
				options?.utm?.content ?? null
			)
			.first<DynamicCode>();

		if (!result) throw new Error('Failed to create link');
		return result;
	} catch (err) {
		// D1 surfaces UNIQUE constraint violations as a generic error containing "UNIQUE constraint failed".
		// Re-throw as a 409 so callers get a deterministic, user-friendly response instead of a 500.
		if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
			throw error(409, 'This alias is already taken');
		}
		throw err;
	}
}

/**
 * Disable a redirect because a background recheck blocked its destination.
 * Only touches the row if it is still active and still serves the URL that
 * was judged (same destination and same UTM fields, which the redirect
 * worker appends), so a link changed or deactivated in the meantime is left
 * alone. Returns true if the row changed.
 *
 * Nothing in the app restores such a link, and its destination cannot be
 * changed while it is disabled (assertNotFlagged in link-gate/route.ts). To
 * restore one by hand after a report shows the flag was wrong:
 *   1. Look at the row: SELECT short_code, custom_alias, destination_url,
 *      utm_source, utm_medium, utm_campaign, utm_term, utm_content, updated_at
 *      FROM redirects WHERE short_code = '<code>';
 *   2. Check that destination (with its UTM fields) yourself, for example
 *      by creating a test link to it, and restore only if it passes.
 *   3. UPDATE redirects SET is_active = 1, disabled_reason = NULL
 *      WHERE short_code = '<code>' AND disabled_reason = 'destination_flagged';
 *   4. Delete the KV key redirect:<code>, or wait up to an hour for it to expire.
 */
export async function disableFlaggedRedirect(
	db: D1Database,
	shortCode: string,
	destinationUrl: string,
	utm: UTMParams | undefined
): Promise<boolean> {
	const res = await db
		.prepare(
			`UPDATE redirects SET is_active = 0, disabled_reason = 'destination_flagged', updated_at = datetime('now')
			 WHERE short_code = ? AND destination_url = ? AND is_active = 1
			   AND utm_source IS ? AND utm_medium IS ? AND utm_campaign IS ? AND utm_term IS ? AND utm_content IS ?`
		)
		.bind(
			shortCode,
			destinationUrl,
			utm?.source ?? null,
			utm?.medium ?? null,
			utm?.campaign ?? null,
			utm?.term ?? null,
			utm?.content ?? null
		)
		.run();
	return (res.meta?.changes ?? 0) > 0;
}

/** Same TTL as the redirect worker's KV cache (redirect-worker/src/index.ts). */
const REDIRECT_CACHE_TTL_S = 3600;

/**
 * Write a redirect's current row into the redirect worker's KV cache under its
 * canonical short_code only. Alias lookups always resolve precedence in D1 so a
 * cached alias can never override or collide with another row's short_code.
 */
export async function cacheRedirectRow(kv: KVNamespace, db: D1Database, shortCode: string): Promise<void> {
	const row = await db
		.prepare('SELECT * FROM redirects WHERE short_code = ?')
		.bind(shortCode)
		.first<DynamicCode>();
	if (!row) return;
	await kv.put(`redirect:${row.short_code}`, JSON.stringify(row), { expirationTtl: REDIRECT_CACHE_TTL_S });
}

/** Check if a custom alias is available */
export async function isAliasAvailable(db: D1Database, alias: string): Promise<boolean> {
	// Check both short_code and custom_alias columns
	const existing = await db
		.prepare('SELECT 1 FROM redirects WHERE short_code = ? OR custom_alias = ?')
		.bind(alias, alias)
		.first();
	return !existing;
}

/** Validate short code for safe interpolation into Analytics Engine SQL */
function sanitizeCode(value: string): string {
	if (!/^[a-zA-Z0-9_-]+$/.test(value)) {
		throw error(400, 'Invalid short code');
	}
	return value;
}

/** Query Analytics Engine via SQL API */
async function queryAnalytics(
	accountId: string,
	apiToken: string,
	sql: string
): Promise<{ data: Record<string, unknown>[] }> {
	const res = await fetch(
		`https://api.cloudflare.com/client/v4/accounts/${accountId}/analytics_engine/sql`,
		{
			method: 'POST',
			headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'text/plain' },
			body: sql
		}
	);
	if (!res.ok) {
		const text = await res.text();
		throw new Error(`Analytics Engine query failed: ${res.status} ${text}`);
	}
	const parsed = (await res.json()) as { data?: unknown } | null;
	if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.data)) {
		throw new Error('Analytics Engine returned malformed response');
	}
	return { data: parsed.data as Record<string, unknown>[] };
}

/** Get click logs for a short code */
export async function getClickLogs(
	platform: App.Platform | undefined,
	shortCode: string,
	limit = 100
): Promise<ClickLog[]> {
	// Analytics Engine SQL does not support parameterized queries — all interpolated values must
	// be validated before use. `shortCode` passes through sanitizeCode() (alphanumeric/dash/underscore
	// only). `limit` is asserted to be a safe integer to prevent numeric injection.
	if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
		throw new Error('invalid limit');
	}

	const accountId = platform?.env?.CF_ACCOUNT_ID;
	const apiToken = platform?.env?.CF_ANALYTICS_TOKEN;

	if (!accountId || !apiToken) {
		const db = platform?.env?.DB;
		return db ? getClickLogsFromD1(db, shortCode, limit) : [];
	}

	const code = sanitizeCode(shortCode);
	try {
		const result = await queryAnalytics(accountId, apiToken,
			`SELECT timestamp as clicked_at, blob1 as country, blob2 as city, blob3 as region, blob4 as device_type, blob5 as referer FROM nah_clicks WHERE index1 = '${code}' ORDER BY timestamp DESC LIMIT ${limit}`
		);

		return result.data.map((row, i) => ({
			id: i,
			short_code: shortCode,
			clicked_at: row.clicked_at as string,
			country: (row.country as string) || null,
			city: (row.city as string) || null,
			region: (row.region as string) || null,
			device_type: (row.device_type as string) || null,
			referer: (row.referer as string) || null
		}));
	} catch {
		const db = platform?.env?.DB;
		return db ? getClickLogsFromD1(db, shortCode, limit) : [];
	}
}

/** Get aggregated click statistics */
export async function getClickStats(
	platform: App.Platform | undefined,
	shortCode: string
): Promise<ClickStats> {
	const accountId = platform?.env?.CF_ACCOUNT_ID;
	const apiToken = platform?.env?.CF_ANALYTICS_TOKEN;

	if (!accountId || !apiToken) {
		const db = platform?.env?.DB;
		return db
			? getClickStatsFromD1(db, shortCode)
			: { available: false, total: 0, byCountry: [], byDay: [], byDevice: [], byReferer: [] };
	}

	const code = sanitizeCode(shortCode);
	const ds = 'nah_clicks';

	try {
		const [totalResult, countryResult, dayResult, deviceResult, refererResult] = await Promise.all([
			queryAnalytics(accountId, apiToken,
				`SELECT count() as total FROM ${ds} WHERE index1 = '${code}'`),
			queryAnalytics(accountId, apiToken,
				`SELECT blob1 as country, count() as count FROM ${ds} WHERE index1 = '${code}' AND blob1 != '' GROUP BY blob1 ORDER BY count DESC LIMIT 20`),
			queryAnalytics(accountId, apiToken,
				`SELECT toDate(timestamp) as date, count() as count FROM ${ds} WHERE index1 = '${code}' GROUP BY date ORDER BY date DESC LIMIT 30`),
			queryAnalytics(accountId, apiToken,
				`SELECT blob4 as device, count() as count FROM ${ds} WHERE index1 = '${code}' AND blob4 != '' GROUP BY blob4 ORDER BY count DESC`),
			queryAnalytics(accountId, apiToken,
				`SELECT IF(blob5 = '', 'Direct', blob5) as referer, count() as count FROM ${ds} WHERE index1 = '${code}' GROUP BY referer ORDER BY count DESC LIMIT 10`)
		]);

		return {
			available: true,
			total: (totalResult.data[0]?.total as number) ?? 0,
			byCountry: countryResult.data as { country: string; count: number }[],
			byDay: dayResult.data as { date: string; count: number }[],
			byDevice: deviceResult.data as { device: string; count: number }[],
			byReferer: refererResult.data as { referer: string; count: number }[]
		};
	} catch {
		const db = platform?.env?.DB;
		return db
			? getClickStatsFromD1(db, shortCode)
			: { available: false, total: 0, byCountry: [], byDay: [], byDevice: [], byReferer: [] };
	}
}

/** D1 fallback for historical click logs when Analytics Engine is not configured */
async function getClickLogsFromD1(
	db: D1Database,
	shortCode: string,
	limit = 100
): Promise<ClickLog[]> {
	const { results } = await db
		.prepare(
			'SELECT id, short_code, clicked_at, country, city, region, device_type, referer FROM click_logs WHERE short_code = ? ORDER BY clicked_at DESC LIMIT ?'
		)
		.bind(shortCode, limit)
		.all<ClickLog>();
	return results;
}

/** D1 fallback for historical click stats when Analytics Engine is not configured */
async function getClickStatsFromD1(db: D1Database, shortCode: string): Promise<ClickStats> {
	const [totalRow, byCountry, byDay, byDevice, byReferer] = await Promise.all([
		db
			.prepare('SELECT COUNT(*) as total FROM click_logs WHERE short_code = ?')
			.bind(shortCode)
			.first<{ total: number }>(),
		db
			.prepare(
				'SELECT country, COUNT(*) as count FROM click_logs WHERE short_code = ? AND country IS NOT NULL GROUP BY country ORDER BY count DESC LIMIT 20'
			)
			.bind(shortCode)
			.all<{ country: string; count: number }>(),
		db
			.prepare(
				"SELECT date(clicked_at) as date, COUNT(*) as count FROM click_logs WHERE short_code = ? GROUP BY date(clicked_at) ORDER BY date DESC LIMIT 30"
			)
			.bind(shortCode)
			.all<{ date: string; count: number }>(),
		db
			.prepare(
				'SELECT device_type as device, COUNT(*) as count FROM click_logs WHERE short_code = ? AND device_type IS NOT NULL GROUP BY device_type ORDER BY count DESC'
			)
			.bind(shortCode)
			.all<{ device: string; count: number }>(),
		db
			.prepare(
				"SELECT COALESCE(referer, 'Direct') as referer, COUNT(*) as count FROM click_logs WHERE short_code = ? GROUP BY referer ORDER BY count DESC LIMIT 10"
			)
			.bind(shortCode)
			.all<{ referer: string; count: number }>()
	]);

	const total = totalRow?.total ?? 0;
	return {
		available: total > 0,
		total,
		byCountry: byCountry.results,
		byDay: byDay.results,
		byDevice: byDevice.results,
		byReferer: byReferer.results
	};
}

/** Report a link as abusive. Auto-deactivates after 3 unique reports.
 *  `reporterKey` is a salted hash of the reporter's network (never the IP).
 *  One open report per key per short_code; duplicates are silently ignored.
 *  Reports without a key are recorded for review but do not count toward
 *  auto-deactivation, so they cannot be used to bomb a link offline.
 */
export async function reportLink(
	db: D1Database,
	shortCode: string,
	reason: string,
	reporterIp?: string
): Promise<void> {
	// Skip duplicate reports from the same reporter key to prevent report-bombing.
	if (reporterIp) {
		const existing = await db
			.prepare(
				'SELECT 1 FROM reported_links WHERE short_code = ? AND reporter_ip = ? AND resolved = 0'
			)
			.bind(shortCode, reporterIp)
			.first();
		if (existing) return;
	}

	await db
		.prepare('INSERT INTO reported_links (short_code, reason, reporter_ip) VALUES (?, ?, ?)')
		.bind(shortCode, reason, reporterIp ?? null)
		.run();

	// Check if threshold reached (3 unresolved reports)
	const countRow = await db
		.prepare(
			'SELECT COUNT(*) as count FROM reported_links WHERE short_code = ? AND resolved = 0 AND reporter_ip IS NOT NULL'
		)
		.bind(shortCode)
		.first<{ count: number }>();

	if (countRow && countRow.count >= 3) {
		await deactivateRedirect(db, shortCode);
	}
}
