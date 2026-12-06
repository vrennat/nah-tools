/**
 * Failed-passphrase throttle, backed by D1 (migration 0007, tables
 * passphrase_attempts, passphrase_leases, and passphrase_salts).
 *
 * Two fixed-window counters per attempt: one for the target (short code or bio
 * handle) and one for the client network (IPv4 address or IPv6 /64, hashed with
 * an atomically-elected daily salt in D1 so raw IP addresses are never stored;
 * skipped when CF-Connecting-IP is absent).
 *
 * Admission, pre-verification check, and settlement are atomic and fail-closed:
 * - Before bcrypt runs, one atomic D1 batch prunes expired rows, checks both
 *   target and network quotas (active failures + unexpired in-flight leases),
 *   and inserts an expiring lease row (`LEASE_TTL_MS = 60s`) using SQLite's
 *   database-side clock (`unixepoch('subsec') * 1000`). Immediately before
 *   running bcrypt, D1 is checked to confirm the lease still exists and is
 *   unexpired so a removed or expired reservation never authorizes bcrypt.
 * - For every request with a client IP, both adjacent-day IP salts are ensured
 *   in `passphrase_salts` (yesterday on [00:00, 23:45) and tomorrow on
 *   [23:45, next 00:15)) and both buckets are summed in the same atomic
 *   admission query so lockouts, salt rotations, and in-flight verifications
 *   spanning UTC midnight are never split or missed even across skewed clocks.
 * - If D1 fails during salt resolution/cleanup, admission, Retry-After lookup,
 *   pre-verification check, or settlement, the request fails closed with 503
 *   and logs a fixed reason code with no IP or target.
 * - Both success and failure settlement execute in a single D1 batch whose
 *   first statement atomically stamps `settled_at` from SQLite's database-side
 *   clock only if `settled_at IS NULL AND expires_at > db_now`. Every
 *   subsequent statement in the batch shares that exact `settled_at` timestamp
 *   and requires `settled_at IS NOT NULL`, then consumes the lease via
 *   `DELETE ... RETURNING lease_id`. If the lease expired while waiting for D1
 *   or was pruned, zero mutations apply and the Worker fails closed with 503.
 * - Target failure clearing advances a monotonic `cleared_seq` watermark up to
 *   `admitted_seq` only when `window_id = admitted_window_id`, so concurrent
 *   valid logins cannot double-subtract or clear newer failures or replacement
 *   windows.
 *
 * When platform.env.DB is absent (local dev), limiting is skipped.
 */

import { error, isHttpError, type RequestEvent } from '@sveltejs/kit';
import { hashIdentity, networkKey } from '$server/creation-limits';

const WINDOW_SECONDS = 15 * 60;
const WINDOW_MS = WINDOW_SECONDS * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Database-side epoch milliseconds evaluated inside D1/SQLite. */
const DB_NOW_MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
/** Pending verification lease TTL; safely above Worker wall time, well below the 15m lockout window. */
export const LEASE_TTL_MS = 60 * 1000;
export const MAX_FAILURES_PER_TARGET = 10;
export const MAX_FAILURES_PER_IP = 30;
const SERVICE_UNAVAILABLE_MESSAGE = 'Authentication temporarily unavailable. Please try again later.';

export type LimitEvent = Pick<RequestEvent, 'platform' | 'request'> & {
	locals?: App.Locals;
};

interface RetrySnapshotRow {
	db_now: number;
	target_failures: number;
	target_reset_at: number | null;
	target_leases: number;
	target_min_exp: number | null;
	ip_failures: number;
	ip_single_max_reset: number | null;
	ip_min_reset: number | null;
	ip_leases: number;
	ip_min_exp: number | null;
}

interface IpBuckets {
	primary: string;
	adjacent: string | null;
	/** Inclusive D1 epoch-ms start while [primary, adjacent] cover D1's clock (null for non-rotating fallback). */
	validFromMs: number | null;
	/** Exclusive D1 epoch-ms deadline while [primary, adjacent] cover D1's clock (null for non-rotating fallback). */
	validUntilMs: number | null;
}

const UNKNOWN_IP_BUCKET = 'ip:unknown';
/** D1's own UTC yesterday date (`YYYY-MM-DD`) so Worker clock skew can never purge a salt D1 still needs. */
const DB_YESTERDAY_SQL = "date(CAST(unixepoch('subsec') AS INTEGER) - 86400, 'unixepoch')";

function logLimitError(reason: string): void {
	console.error(JSON.stringify({ event: 'passphrase_limit_error', reason }));
}

const VALID_SALT_RE = /^[0-9a-f]{64}$/i;

function isValidSalt(value: unknown): value is string {
	return typeof value === 'string' && VALID_SALT_RE.test(value);
}

function isNonNegSafeInt(value: unknown): value is number {
	return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNullableSafeInt(value: unknown): value is number | null {
	return value === null || (typeof value === 'number' && Number.isSafeInteger(value));
}

function isDenseArray(value: unknown): value is unknown[] {
	if (!Array.isArray(value)) return false;
	for (let i = 0; i < value.length; i++) {
		if (!(i in value)) return false;
	}
	return true;
}

function batchSucceeded(results: unknown, expectedLength: number): results is D1Result[] {
	if (!isDenseArray(results) || results.length !== expectedLength) return false;
	for (let i = 0; i < expectedLength; i++) {
		const item = results[i] as D1Result | null | undefined;
		if (!item || typeof item !== 'object' || item.success !== true) return false;
		if (item.results !== undefined && !isDenseArray(item.results)) return false;
	}
	return true;
}

function getBatchRows<T>(results: D1Result[], index: number): T[] | null {
	const rows = results[index]?.results;
	return isDenseArray(rows) ? (rows as T[]) : null;
}

function utcDay(nowMs: number): string {
	return new Date(nowMs).toISOString().slice(0, 10);
}

function msSinceUtcMidnight(nowMs: number): number {
	const d = new Date(nowMs);
	return (
		((d.getUTCHours() * 60 + d.getUTCMinutes()) * 60 + d.getUTCSeconds()) * 1000 +
		d.getUTCMilliseconds()
	);
}

function randomSaltHex(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Atomically get or create a UTC day's salt in D1 so concurrent requests always
 * agree on one salt. Purges salts strictly older than D1's own UTC yesterday so
 * Worker clock skew can never discard a salt D1 still needs. Fails closed with
 * 503 on any D1 error.
 */
async function getOrCreateDailySalt(db: D1Database, day: string): Promise<string> {
	try {
		const existing = await db
			.prepare('SELECT salt FROM passphrase_salts WHERE day = ?1')
			.bind(day)
			.first<{ salt?: unknown }>();
		if (existing !== null && existing !== undefined) {
			if (!isValidSalt(existing.salt)) {
				logLimitError('salt_invalid');
				throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
			}
			return existing.salt;
		}

		// Purge expired salts BEFORE inserting the new day's salt so a failing
		// DELETE can never leave the new salt committed and let later requests
		// bypass cleanup on the existing-salt fast path.
		const cleanupRes = await db.prepare(`DELETE FROM passphrase_salts WHERE day < ${DB_YESTERDAY_SQL}`).run();
		if (!cleanupRes || cleanupRes.success !== true) {
			logLimitError('salt_failed');
			throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
		}
		const insertRes = await db
			.prepare('INSERT OR IGNORE INTO passphrase_salts (day, salt) VALUES (?1, ?2)')
			.bind(day, randomSaltHex())
			.run();
		if (!insertRes || insertRes.success !== true) {
			logLimitError('salt_failed');
			throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
		}
		const row = await db
			.prepare('SELECT salt FROM passphrase_salts WHERE day = ?1')
			.bind(day)
			.first<{ salt?: unknown }>();
		if (!row || !isValidSalt(row.salt)) {
			logLimitError('salt_missing');
			throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
		}
		return row.salt;
	} catch (e) {
		if (isHttpError(e)) throw e;
		logLimitError('salt_failed');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}
}

async function resolveIpBuckets(
	db: D1Database,
	ip: string | null,
	now: number
): Promise<IpBuckets> {
	if (!ip) {
		// When CF-Connecting-IP is absent, reserve against a shared fallback
		// network bucket so the 30-attempt network cap is never bypassed.
		return { primary: UNKNOWN_IP_BUCKET, adjacent: null, validFromMs: null, validUntilMs: null };
	}

	const net = networkKey(ip);
	const today = utcDay(now);
	const yesterday = utcDay(now - DAY_MS);
	const msInDay = msSinceUtcMidnight(now);
	const todayStartMs = now - msInDay;

	const todaySalt = await getOrCreateDailySalt(db, today);
	const primary = `ip:${today}:${await hashIdentity(todaySalt, 'pplimit', net)}`;

	let adjacent: string;
	let validFromMs: number;
	let validUntilMs: number;
	if (DAY_MS - msInDay <= WINDOW_MS) {
		// At or within 15m before 00:00 UTC ([23:45:00.000, next 00:15:00.000)):
		// ensure tomorrow's salt so isolates on either side of midnight enforce
		// one combined cap atomically.
		const tomorrow = utcDay(now + DAY_MS);
		const tomorrowSalt = await getOrCreateDailySalt(db, tomorrow);
		adjacent = `ip:${tomorrow}:${await hashIdentity(tomorrowSalt, 'pplimit', net)}`;
		validFromMs = todayStartMs + DAY_MS - WINDOW_MS;
		validUntilMs = todayStartMs + DAY_MS + WINDOW_MS;
	} else {
		// Across [00:00:00.000, 23:45:00.000), always ensure yesterday's salt so
		// another isolate with a lagging clock can never create yesterday's salt
		// and settle failures into a bucket this admission attempt skipped.
		const yesterdaySalt = await getOrCreateDailySalt(db, yesterday);
		adjacent = `ip:${yesterday}:${await hashIdentity(yesterdaySalt, 'pplimit', net)}`;
		validFromMs = todayStartMs;
		validUntilMs = todayStartMs + DAY_MS - WINDOW_MS;
	}

	return { primary, adjacent, validFromMs, validUntilMs };
}

type AdmitResult =
	| { status: 'admitted'; leaseId: string }
	| { status: 'blocked' }
	| { status: 'stale_buckets'; dbNow: number };

/**
 * Atomically prune expired rows, verify D1's clock is inside [validFromMs,
 * validUntilMs), check both target and network quotas, and insert one expiring
 * lease row using D1's database-side clock.
 */
async function admitLease(
	db: D1Database,
	targetBucket: string,
	ipBuckets: IpBuckets
): Promise<AdmitResult> {
	const leaseId = crypto.randomUUID();
	const ipPrimary = ipBuckets.primary;
	const ipAdjacent = ipBuckets.adjacent ?? ipPrimary;
	const validFromMs = ipBuckets.validFromMs;
	const validUntilMs = ipBuckets.validUntilMs;

	try {
		const results = await db.batch([
			db.prepare(`DELETE FROM passphrase_leases WHERE expires_at <= ${DB_NOW_MS}`),
			db.prepare(`DELETE FROM passphrase_attempts WHERE reset_at <= ${DB_NOW_MS}`),
			db.prepare(`DELETE FROM passphrase_salts WHERE day < ${DB_YESTERDAY_SQL}`),
			db
				.prepare(
					`WITH clock(now_ms) AS MATERIALIZED (SELECT ${DB_NOW_MS})
					 INSERT INTO passphrase_leases (lease_id, target_bucket, ip_bucket, admitted_seq, admitted_window_id, expires_at)
					 SELECT
					   ?1,
					   ?2,
					   ?3,
					   COALESCE(
					     (SELECT failures FROM passphrase_attempts WHERE bucket = ?2 AND reset_at > clock.now_ms),
					     0
					   ),
					   (SELECT window_id FROM passphrase_attempts WHERE bucket = ?2 AND reset_at > clock.now_ms),
					   clock.now_ms + ?4
					 FROM clock
					 WHERE
					   (?8 IS NULL OR (clock.now_ms >= ?8 AND clock.now_ms < ?9))
					   AND (
					     COALESCE(
					       (SELECT MAX(0, failures - cleared_seq) FROM passphrase_attempts WHERE bucket = ?2 AND reset_at > clock.now_ms),
					       0
					     ) + (
					       SELECT COUNT(*) FROM passphrase_leases
					       WHERE target_bucket = ?2 AND expires_at > clock.now_ms
					     )
					   ) < ?5
					   AND (
					     COALESCE(
					       (SELECT SUM(MAX(0, failures - cleared_seq)) FROM passphrase_attempts
					        WHERE bucket IN (?3, ?6) AND reset_at > clock.now_ms),
					       0
					     ) + (
					       SELECT COUNT(*) FROM passphrase_leases
					       WHERE ip_bucket IN (?3, ?6) AND expires_at > clock.now_ms
					     )
					   ) < ?7
					 RETURNING lease_id`
				)
				.bind(
					leaseId,
					targetBucket,
					ipPrimary,
					LEASE_TTL_MS,
					MAX_FAILURES_PER_TARGET,
					ipAdjacent,
					MAX_FAILURES_PER_IP,
					validFromMs,
					validUntilMs
				),
			db
				.prepare(
					`WITH clock(now_ms) AS MATERIALIZED (SELECT ${DB_NOW_MS})
					 SELECT
					   clock.now_ms AS db_now,
					   CASE
					     WHEN (
					       COALESCE(
					         (SELECT MAX(0, failures - cleared_seq) FROM passphrase_attempts WHERE bucket = ?1 AND reset_at > clock.now_ms),
					         0
					       ) + (
					         SELECT COUNT(*) FROM passphrase_leases
					         WHERE target_bucket = ?1 AND expires_at > clock.now_ms
					       )
					     ) >= ?2
					     OR (
					       COALESCE(
					         (SELECT SUM(MAX(0, failures - cleared_seq)) FROM passphrase_attempts
					          WHERE bucket IN (?3, ?4) AND reset_at > clock.now_ms),
					         0
					       ) + (
					         SELECT COUNT(*) FROM passphrase_leases
					         WHERE ip_bucket IN (?3, ?4) AND expires_at > clock.now_ms
					       )
					     ) >= ?5
					     THEN 1
					     ELSE 0
					   END AS quota_blocked
					 FROM clock`
				)
				.bind(
					targetBucket,
					MAX_FAILURES_PER_TARGET,
					ipPrimary,
					ipAdjacent,
					MAX_FAILURES_PER_IP
				)
		]);

		if (!batchSucceeded(results, 5)) {
			logLimitError('reserve_failed');
			throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
		}
		// Cleanup DELETE statements return no rows; classifier SELECT must return exactly 1 row.
		for (const idx of [0, 1, 2]) {
			const cleanupRows = results[idx]?.results;
			if (cleanupRows !== undefined && cleanupRows.length !== 0) {
				logLimitError('reserve_failed');
				throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
			}
		}
		const insertRows = getBatchRows<{ lease_id?: unknown }>(results, 3);
		const checkRows = getBatchRows<{ db_now?: unknown; quota_blocked?: unknown }>(results, 4);
		if (!insertRows || !checkRows || checkRows.length !== 1) {
			logLimitError('reserve_failed');
			throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
		}
		if (insertRows.length === 1 && insertRows[0]?.lease_id === leaseId) {
			return { status: 'admitted', leaseId };
		}
		if (insertRows.length > 0) {
			logLimitError('reserve_failed');
			throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
		}

		const checkRow = checkRows[0];
		const dbNow = checkRow?.db_now;
		const quotaBlocked = checkRow?.quota_blocked === 1;
		if (typeof dbNow !== 'number' || !Number.isSafeInteger(dbNow)) {
			logLimitError('reserve_failed');
			throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
		}
		if (
			!quotaBlocked ||
			(validFromMs !== null && validUntilMs !== null && (dbNow < validFromMs || dbNow >= validUntilMs))
		) {
			return { status: 'stale_buckets', dbNow };
		}
		return { status: 'blocked' };
	} catch (e) {
		if (isHttpError(e)) throw e;
		logLimitError('reserve_failed');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}
}

/**
 * Confirm D1 still holds this unexpired, unsettled lease immediately before
 * running bcrypt, and reject a response that arrived past the D1-verified
 * deadline. Fails closed with 503 if removed, expired, or D1 errors.
 */
async function assertLeaseActive(db: D1Database, leaseId: string): Promise<void> {
	const startedAt = Date.now();
	let row: { expires_at: number; db_now: number } | null;
	try {
		row = await db
			.prepare(
				`WITH clock(now_ms) AS MATERIALIZED (SELECT ${DB_NOW_MS})
				 SELECT l.expires_at, clock.now_ms AS db_now
				 FROM passphrase_leases l, clock
				 WHERE l.lease_id = ?1 AND l.settled_at IS NULL AND l.expires_at > clock.now_ms`
			)
			.bind(leaseId)
			.first<{ expires_at: number; db_now: number }>();
	} catch {
		logLimitError('lease_check_failed');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}
	const elapsedMs = Math.max(0, Date.now() - startedAt);
	if (
		!row ||
		!Number.isSafeInteger(row.expires_at) ||
		!Number.isSafeInteger(row.db_now) ||
		row.expires_at - row.db_now <= elapsedMs
	) {
		await releaseLease(db, leaseId);
		logLimitError('lease_expired_before_verify');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}
}

async function computeRetryDelaySeconds(
	db: D1Database,
	targetBucket: string,
	ipBuckets: IpBuckets
): Promise<number> {
	const blockingResets: number[] = [];
	const ipPrimary = ipBuckets.primary;
	const ipAdjacent = ipBuckets.adjacent ?? ipPrimary;
	let row: RetrySnapshotRow | null;

	try {
		// Evaluate target + network failures, active leases, and db_now in one
		// SQLite statement with a single materialized database-side timestamp.
		row = await db
			.prepare(
				`WITH clock(now_ms) AS MATERIALIZED (SELECT ${DB_NOW_MS})
				 SELECT
				   clock.now_ms AS db_now,
				   COALESCE(
				     (SELECT MAX(0, failures - cleared_seq) FROM passphrase_attempts
				      WHERE bucket = ?1 AND reset_at > clock.now_ms),
				     0
				   ) AS target_failures,
				   (SELECT reset_at FROM passphrase_attempts
				    WHERE bucket = ?1 AND reset_at > clock.now_ms) AS target_reset_at,
				   (SELECT COUNT(*) FROM passphrase_leases
				    WHERE target_bucket = ?1 AND expires_at > clock.now_ms) AS target_leases,
				   (SELECT MIN(expires_at) FROM passphrase_leases
				    WHERE target_bucket = ?1 AND expires_at > clock.now_ms) AS target_min_exp,
				   COALESCE(
				     (SELECT SUM(MAX(0, failures - cleared_seq)) FROM passphrase_attempts
				      WHERE bucket IN (?2, ?3) AND reset_at > clock.now_ms),
				     0
				   ) AS ip_failures,
				   (SELECT MAX(reset_at) FROM passphrase_attempts
				    WHERE bucket IN (?2, ?3) AND reset_at > clock.now_ms
				      AND MAX(0, failures - cleared_seq) >= ?4) AS ip_single_max_reset,
				   (SELECT MIN(reset_at) FROM passphrase_attempts
				    WHERE bucket IN (?2, ?3) AND reset_at > clock.now_ms) AS ip_min_reset,
				   (SELECT COUNT(*) FROM passphrase_leases
				    WHERE ip_bucket IN (?2, ?3) AND expires_at > clock.now_ms) AS ip_leases,
				   (SELECT MIN(expires_at) FROM passphrase_leases
				    WHERE ip_bucket IN (?2, ?3) AND expires_at > clock.now_ms) AS ip_min_exp
				 FROM clock`
			)
			.bind(targetBucket, ipPrimary, ipAdjacent, MAX_FAILURES_PER_IP)
			.first<RetrySnapshotRow>();
	} catch {
		logLimitError('reset_read_failed');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}

	if (
		!row ||
		typeof row.db_now !== 'number' ||
		!Number.isSafeInteger(row.db_now) ||
		!isNonNegSafeInt(row.target_failures) ||
		!isNonNegSafeInt(row.target_leases) ||
		!isNonNegSafeInt(row.ip_failures) ||
		!isNonNegSafeInt(row.ip_leases) ||
		!isNullableSafeInt(row.target_reset_at) ||
		!isNullableSafeInt(row.target_min_exp) ||
		!isNullableSafeInt(row.ip_single_max_reset) ||
		!isNullableSafeInt(row.ip_min_reset) ||
		!isNullableSafeInt(row.ip_min_exp)
	) {
		logLimitError('reset_read_failed');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}

	const dbNow = row.db_now;
	if (
		(row.target_failures > 0 && (row.target_reset_at === null || row.target_reset_at <= dbNow)) ||
		(row.target_leases > 0 && (row.target_min_exp === null || row.target_min_exp <= dbNow)) ||
		(row.ip_failures > 0 && (row.ip_min_reset === null || row.ip_min_reset <= dbNow)) ||
		(row.ip_leases > 0 && (row.ip_min_exp === null || row.ip_min_exp <= dbNow))
	) {
		logLimitError('reset_read_failed');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}
	if (row.target_failures + row.target_leases >= MAX_FAILURES_PER_TARGET) {
		if (row.target_failures >= MAX_FAILURES_PER_TARGET && row.target_reset_at !== null) {
			blockingResets.push(row.target_reset_at);
		} else {
			const candidates = [row.target_reset_at, row.target_min_exp].filter(
				(v): v is number => typeof v === 'number' && v > dbNow
			);
			blockingResets.push(candidates.length > 0 ? Math.min(...candidates) : dbNow + 1000);
		}
	}

	if (row.ip_failures + row.ip_leases >= MAX_FAILURES_PER_IP) {
		if (row.ip_single_max_reset !== null) {
			blockingResets.push(row.ip_single_max_reset);
		} else {
			const candidates = [row.ip_min_reset, row.ip_min_exp].filter(
				(v): v is number => typeof v === 'number' && v > dbNow
			);
			blockingResets.push(candidates.length > 0 ? Math.min(...candidates) : dbNow + 1000);
		}
	}

	const untilMs = blockingResets.length > 0 ? Math.max(...blockingResets) : dbNow + 1000;
	return Math.max(1, Math.ceil((untilMs - dbNow) / 1000));
}

/**
 * Atomically validate the lease against D1's database-side clock, stamp
 * `settled_at` once, advance the target's `cleared_seq` watermark up to
 * `admitted_seq` within `admitted_window_id`, and consume the lease in one
 * D1 batch. Fails closed with 503 if the lease expired/disappeared or D1 errors.
 */
async function settleSuccess(db: D1Database, leaseId: string, targetBucket: string): Promise<void> {
	let results: D1Result[];
	try {
		results = await db.batch([
			db
				.prepare(
					`WITH clock(now_ms) AS MATERIALIZED (SELECT ${DB_NOW_MS})
					 UPDATE passphrase_leases
					 SET settled_at = (SELECT now_ms FROM clock)
					 WHERE lease_id = ?1 AND settled_at IS NULL AND expires_at > (SELECT now_ms FROM clock)`
				)
				.bind(leaseId),
			db
				.prepare(
					`UPDATE passphrase_attempts
					 SET cleared_seq = MAX(
					   cleared_seq,
					   MIN(
					     failures,
					     COALESCE(
					       (SELECT admitted_seq FROM passphrase_leases WHERE lease_id = ?2 AND settled_at IS NOT NULL),
					       0
					     )
					   )
					 )
					 WHERE bucket = ?1
					   AND window_id = (
					     SELECT admitted_window_id FROM passphrase_leases
					     WHERE lease_id = ?2 AND settled_at IS NOT NULL
					   )
					   AND EXISTS (
					     SELECT 1 FROM passphrase_leases WHERE lease_id = ?2 AND settled_at IS NOT NULL
					   )`
				)
				.bind(targetBucket, leaseId),
			db
				.prepare(
					`DELETE FROM passphrase_attempts
					 WHERE bucket = ?1
					   AND failures <= cleared_seq
					   AND window_id = (
					     SELECT admitted_window_id FROM passphrase_leases
					     WHERE lease_id = ?2 AND settled_at IS NOT NULL
					   )
					   AND EXISTS (
					     SELECT 1 FROM passphrase_leases WHERE lease_id = ?2 AND settled_at IS NOT NULL
					   )`
				)
				.bind(targetBucket, leaseId),
			db
				.prepare('DELETE FROM passphrase_leases WHERE lease_id = ?1 AND settled_at IS NOT NULL RETURNING lease_id')
				.bind(leaseId)
		]);
	} catch {
		logLimitError('reset_failed');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}
	const consumed = batchSucceeded(results, 4) ? getBatchRows<{ lease_id?: unknown }>(results, 3) : null;
	if (!consumed || consumed.length !== 1 || consumed[0]?.lease_id !== leaseId) {
		await releaseLease(db, leaseId);
		logLimitError('lease_invalid_before_success_settle');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}
}

/**
 * Atomically validate the lease against D1's database-side clock, stamp
 * `settled_at` once, convert the lease into completed target + network failures
 * using that exact shared `settled_at` timestamp, and consume the lease in one
 * D1 batch. Fails closed with 503 if the lease expired/disappeared or D1 errors.
 */
async function settleFailure(
	db: D1Database,
	leaseId: string,
	targetBucket: string,
	ipBucket: string | null
): Promise<void> {
	const failureUpsertSql = `INSERT INTO passphrase_attempts (bucket, window_id, failures, cleared_seq, reset_at)
		SELECT ?1, ?4, 1, 0, settled_at + ?3
		FROM passphrase_leases
		WHERE lease_id = ?2 AND settled_at IS NOT NULL
		ON CONFLICT(bucket) DO UPDATE SET
		  window_id = CASE WHEN passphrase_attempts.reset_at <= excluded.reset_at - ?3 THEN excluded.window_id ELSE passphrase_attempts.window_id END,
		  failures = CASE WHEN passphrase_attempts.reset_at <= excluded.reset_at - ?3 THEN 1 ELSE passphrase_attempts.failures + 1 END,
		  cleared_seq = CASE WHEN passphrase_attempts.reset_at <= excluded.reset_at - ?3 THEN 0 ELSE passphrase_attempts.cleared_seq END,
		  reset_at = CASE WHEN passphrase_attempts.reset_at <= excluded.reset_at - ?3 THEN excluded.reset_at ELSE passphrase_attempts.reset_at END`;

	let results: D1Result[];
	try {
		const stmts: D1PreparedStatement[] = [
			db
				.prepare(
					`WITH clock(now_ms) AS MATERIALIZED (SELECT ${DB_NOW_MS})
					 UPDATE passphrase_leases
					 SET settled_at = (SELECT now_ms FROM clock)
					 WHERE lease_id = ?1 AND settled_at IS NULL AND expires_at > (SELECT now_ms FROM clock)`
				)
				.bind(leaseId),
			db.prepare(failureUpsertSql).bind(targetBucket, leaseId, WINDOW_MS, crypto.randomUUID())
		];
		if (ipBucket) {
			stmts.push(db.prepare(failureUpsertSql).bind(ipBucket, leaseId, WINDOW_MS, crypto.randomUUID()));
		}
		stmts.push(
			db
				.prepare('DELETE FROM passphrase_leases WHERE lease_id = ?1 AND settled_at IS NOT NULL RETURNING lease_id')
				.bind(leaseId)
		);
		results = await db.batch(stmts);
	} catch {
		logLimitError('commit_failed');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}
	const expectedBatchLen = ipBucket ? 4 : 3;
	const consumed = batchSucceeded(results, expectedBatchLen)
		? getBatchRows<{ lease_id?: unknown }>(results, expectedBatchLen - 1)
		: null;
	if (!consumed || consumed.length !== 1 || consumed[0]?.lease_id !== leaseId) {
		await releaseLease(db, leaseId);
		logLimitError('lease_invalid_before_failure_settle');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}
}

/** Idempotently release this request's lease; fails closed with 503 on D1 errors. */
async function releaseLease(db: D1Database, leaseId: string): Promise<void> {
	try {
		await db.prepare('DELETE FROM passphrase_leases WHERE lease_id = ?1').bind(leaseId).run();
	} catch {
		logLimitError('release_failed');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}
}

function throwTooManyAttempts(event: LimitEvent, retryAfterSeconds: number): never {
	// Picked up by hooks.server.ts; error() cannot carry response headers.
	if (event.locals) {
		event.locals.retryAfter = Math.max(1, retryAfterSeconds);
	}
	throw error(429, 'Too many failed passphrase attempts. Try again later.');
}

/**
 * Run `authenticate` (which must throw a 403 HttpError on a wrong passphrase)
 * behind the failure throttle. `target` is namespaced by the caller, e.g.
 * `redirect:abc123` or `bio:handle`.
 */
export async function withPassphraseLimit<T>(
	event: LimitEvent | undefined,
	target: string,
	authenticate: () => Promise<T>
): Promise<T> {
	const db = event?.platform?.env?.DB;
	if (!event || !db) {
		return authenticate();
	}
	if (typeof db.prepare !== 'function' || typeof db.batch !== 'function') {
		logLimitError('db_unusable');
		throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
	}

	const now = Date.now();
	const targetBucket = `t:${target}`;
	const ip = event.request.headers.get('cf-connecting-ip');
	let ipBuckets = await resolveIpBuckets(db, ip, now);

	let admit = await admitLease(db, targetBucket, ipBuckets);
	if (admit.status === 'stale_buckets') {
		// D1's clock crossed the day-bucket coverage boundary while salts were
		// resolving; refresh once from D1's clock and fail closed with 503 if still stale.
		ipBuckets = await resolveIpBuckets(db, ip, admit.dbNow);
		admit = await admitLease(db, targetBucket, ipBuckets);
		if (admit.status === 'stale_buckets') {
			logLimitError('stale_day_coverage');
			throw error(503, SERVICE_UNAVAILABLE_MESSAGE);
		}
	}
	if (admit.status === 'blocked') {
		const retryAfterSeconds = await computeRetryDelaySeconds(db, targetBucket, ipBuckets);
		throwTooManyAttempts(event, retryAfterSeconds);
	}
	const leaseId = admit.leaseId;

	// Verify in D1 that the lease still exists and is unexpired immediately before bcrypt.
	await assertLeaseActive(db, leaseId);

	let result: T;
	try {
		result = await authenticate();
	} catch (e) {
		if (isHttpError(e, 403)) {
			await settleFailure(db, leaseId, targetBucket, ipBuckets.primary);
		} else {
			await releaseLease(db, leaseId);
		}
		throw e;
	}

	await settleSuccess(db, leaseId, targetBucket);
	return result;
}
