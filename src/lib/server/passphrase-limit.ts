/**
 * Failed-passphrase throttle, backed by Workers KV.
 *
 * Two fixed-window counters per attempt: one for the target (short code or bio
 * handle) and one for the client network (IPv4 address or IPv6 /64, hashed with
 * the daily salt from creation-limits.ts so raw IP addresses are never stored in
 * KV; skipped when CF-Connecting-IP is absent). While either is at its cap the
 * request gets 429 + Retry-After and bcrypt is never run. A correct passphrase
 * clears the target counter (not the network counter).
 *
 * KV is eventually consistent (writes can take ~60s to reach other locations)
 * and allows 1 write/sec per key, so concurrent or geographically spread
 * attempts can undercount. That is accepted: this is a coarse brake on online
 * guessing, not an exact quota. A failed KV read or write is logged with a
 * fixed reason code (never the key or IP) and ignored.
 *
 * When platform.env.KV is absent (local dev), limiting is skipped.
 */

import { error, isHttpError, type RequestEvent } from '@sveltejs/kit';
import { dailySalt, hashIdentity, networkKey } from '$server/creation-limits';

const WINDOW_SECONDS = 15 * 60;
export const MAX_FAILURES_PER_TARGET = 10;
export const MAX_FAILURES_PER_IP = 30;
/** KV rejects expirations less than 60 seconds out. */
const MIN_KV_TTL = 60;

interface Counter {
	n: number;
	/** Epoch ms when this window ends */
	reset: number;
}

export type LimitEvent = Pick<RequestEvent, 'platform' | 'request'> & {
	locals?: App.Locals;
};

function logLimitError(reason: string): void {
	console.error(JSON.stringify({ event: 'passphrase_limit_error', reason }));
}

function utcDay(nowMs: number): string {
	return new Date(nowMs).toISOString().slice(0, 10);
}

async function readExistingSalt(kv: KVNamespace, nowMs: number): Promise<string | null> {
	try {
		return await kv.get(`salt:create:${utcDay(nowMs)}`);
	} catch {
		logLimitError('salt_read_failed');
		return null;
	}
}

async function read(kv: KVNamespace, key: string, now: number): Promise<Counter | null> {
	try {
		const raw = await kv.get(key);
		if (raw === null || raw === undefined) return null;
		const c = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Counter;
		return c && typeof c.n === 'number' && c.reset > now ? c : null;
	} catch {
		logLimitError('read_failed');
		return null;
	}
}

async function bump(kv: KVNamespace, key: string, prev: Counter | null, now: number) {
	const next: Counter = prev
		? { n: prev.n + 1, reset: prev.reset }
		: { n: 1, reset: now + WINDOW_SECONDS * 1000 };
	const ttl = Math.max(MIN_KV_TTL, Math.ceil((next.reset - now) / 1000));
	try {
		await kv.put(key, JSON.stringify(next), { expirationTtl: ttl });
	} catch {
		logLimitError('write_failed');
	}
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
	const kv = event?.platform?.env?.KV;
	if (!event || !kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') {
		return authenticate();
	}

	// Without CF-Connecting-IP every such client would share one bucket, so the
	// per-network counter is skipped and only the per-target counter applies.
	const ip = event.request.headers.get('cf-connecting-ip');
	const targetKey = `pplimit:t:${target}`;
	const now = Date.now();

	// Only read today's salt on the pre-check path; if none exists yet today, no
	// per-network failure counter can exist yet either, avoiding KV writes on
	// successful logins or non-403 errors.
	let salt = ip ? await readExistingSalt(kv, now) : null;
	let ipKey = ip && salt ? `pplimit:ip:${await hashIdentity(salt, 'pplimit', networkKey(ip))}` : null;

	const [t, i] = await Promise.all([read(kv, targetKey, now), ipKey ? read(kv, ipKey, now) : null]);
	const blocking = [
		t && t.n >= MAX_FAILURES_PER_TARGET ? t : null,
		i && i.n >= MAX_FAILURES_PER_IP ? i : null
	].filter((c): c is Counter => c !== null);
	if (blocking.length > 0) {
		const until = Math.max(...blocking.map((c) => c.reset));
		// Picked up by hooks.server.ts; error() cannot carry response headers.
		if (event.locals) {
			event.locals.retryAfter = Math.max(1, Math.ceil((until - now) / 1000));
		}
		throw error(429, 'Too many failed passphrase attempts. Try again later.');
	}

	try {
		const result = await authenticate();
		if (t && typeof kv.delete === 'function') {
			try {
				await kv.delete(targetKey);
			} catch {
				logLimitError('reset_failed');
			}
		}
		return result;
	} catch (e) {
		if (isHttpError(e, 403)) {
			if (ip && !ipKey) {
				try {
					salt = await dailySalt(kv, new Date(now));
					ipKey = `pplimit:ip:${await hashIdentity(salt, 'pplimit', networkKey(ip))}`;
				} catch {
					logLimitError('salt_write_failed');
				}
			}
			await Promise.all([bump(kv, targetKey, t, now), ipKey && bump(kv, ipKey, i, now)]);
		}
		throw e;
	}
}
