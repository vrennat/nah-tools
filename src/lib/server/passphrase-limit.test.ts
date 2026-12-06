import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { error, isHttpError } from '@sveltejs/kit';
import { migratedDb } from '$server/sqlite-d1';
import {
	withPassphraseLimit,
	LEASE_TTL_MS,
	MAX_FAILURES_PER_TARGET,
	MAX_FAILURES_PER_IP
} from '$server/passphrase-limit';

/** Minimal in-memory KV honoring expirationTtl. */
function fakeKV() {
	const store = new Map<string, { v: string; exp: number }>();
	return {
		store,
		get: vi.fn(async (k: string, type?: string) => {
			const e = store.get(k);
			if (!e || e.exp <= Date.now()) return null;
			return type === 'json' ? JSON.parse(e.v) : e.v;
		}),
		put: vi.fn(async (k: string, v: string, o?: { expirationTtl?: number }) => {
			if (o?.expirationTtl !== undefined && o.expirationTtl < 60) throw new Error('ttl < 60');
			store.set(k, { v, exp: Date.now() + (o?.expirationTtl ?? 1e9) * 1000 });
		}),
		delete: vi.fn(async (k: string) => void store.delete(k))
	};
}

function event(
	db: D1Database | undefined,
	kv: ReturnType<typeof fakeKV> | undefined,
	ip: string | null = '1.1.1.1'
) {
	return {
		platform: { env: { DB: db, KV: kv } } as unknown as App.Platform,
		request: new Request('http://x/', { headers: ip ? { 'cf-connecting-ip': ip } : {} }),
		locals: {} as App.Locals
	};
}

const wrong = () => Promise.reject(error(403, 'Invalid passphrase'));
const right = () => Promise.resolve('ok');
const notFound = () => Promise.reject(error(404, 'not found'));

async function fail(ev: ReturnType<typeof event>, target: string) {
	return withPassphraseLimit(ev, target, wrong).catch((e) => e);
}

let db: D1Database;
let sqlite: import('node:sqlite').DatabaseSync;
let kv: ReturnType<typeof fakeKV>;

beforeEach(() => {
	({ db, sqlite } = migratedDb());
	kv = fakeKV();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('withPassphraseLimit', () => {
	it('skips limiting when DB is absent', async () => {
		const ev = event(undefined, kv);
		for (let i = 0; i < MAX_FAILURES_PER_TARGET + 5; i++) {
			expect(isHttpError(await fail(ev, 'redirect:a'), 403)).toBe(true);
		}
		expect(await withPassphraseLimit(ev, 'redirect:a', right)).toBe('ok');
	});

	it('locks a target after MAX_FAILURES_PER_TARGET failures without running authenticate', async () => {
		for (let i = 0; i < MAX_FAILURES_PER_TARGET; i++) {
			expect(isHttpError(await fail(event(db, kv, `10.0.0.${i}`), 'redirect:a'), 403)).toBe(true);
		}
		const auth = vi.fn(right);
		const ev = event(db, kv, '9.9.9.9');
		const e = await withPassphraseLimit(ev, 'redirect:a', auth).catch((x) => x);
		expect(isHttpError(e, 429)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
		expect(ev.locals?.retryAfter).toBeGreaterThan(0);
		expect(ev.locals?.retryAfter).toBeLessThanOrEqual(15 * 60);
		// Other targets are unaffected
		expect(await withPassphraseLimit(event(db, kv, '9.9.9.9'), 'redirect:b', right)).toBe('ok');
	});

	it('locks an IP after MAX_FAILURES_PER_IP failures across targets', async () => {
		for (let i = 0; i < MAX_FAILURES_PER_IP; i++) {
			await fail(event(db, kv), `redirect:t${i}`);
		}
		const auth = vi.fn(right);
		const ev = event(db, kv);
		const e = await withPassphraseLimit(ev, 'redirect:fresh', auth).catch((x) => x);
		expect(isHttpError(e, 429)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
		expect(ev.locals?.retryAfter).toBeGreaterThan(0);
		// A different IP can still reach the same fresh target (the locked IP's attempt was refunded)
		expect(await withPassphraseLimit(event(db, kv, '2.2.2.2'), 'redirect:fresh', right)).toBe('ok');
	});

	it('enforces the target cap atomically across concurrent in-flight attempts', async () => {
		const auth = vi.fn(async () => {
			await new Promise((r) => setTimeout(r, 10));
			throw error(403, 'Invalid passphrase');
		});
		const results = await Promise.all(
			Array.from({ length: 50 }, (_, i) =>
				withPassphraseLimit(event(db, kv, `10.0.0.${i}`), 'redirect:burst', auth).catch((e) => e)
			)
		);
		expect(auth).toHaveBeenCalledTimes(MAX_FAILURES_PER_TARGET);
		expect(results.filter((e) => isHttpError(e, 403))).toHaveLength(MAX_FAILURES_PER_TARGET);
		expect(results.filter((e) => isHttpError(e, 429))).toHaveLength(50 - MAX_FAILURES_PER_TARGET);
	});

	it('enforces the per-IP cap atomically across concurrent in-flight attempts', async () => {
		const auth = vi.fn(async () => {
			await new Promise((r) => setTimeout(r, 10));
			throw error(403, 'Invalid passphrase');
		});
		const results = await Promise.all(
			Array.from({ length: 50 }, (_, i) =>
				withPassphraseLimit(event(db, kv, '198.51.100.7'), `redirect:burst-${i}`, auth).catch((e) => e)
			)
		);
		expect(auth).toHaveBeenCalledTimes(MAX_FAILURES_PER_IP);
		expect(results.filter((e) => isHttpError(e, 403))).toHaveLength(MAX_FAILURES_PER_IP);
		expect(results.filter((e) => isHttpError(e, 429))).toHaveLength(50 - MAX_FAILURES_PER_IP);
	});

	it('does not let a locked-out IP lock out fresh targets or a locked-out target burn IP budget', async () => {
		// Lock out 1.1.1.1 across distinct targets
		for (let i = 0; i < MAX_FAILURES_PER_IP; i++) {
			await fail(event(db, kv, '1.1.1.1'), `redirect:ipburn-${i}`);
		}
		// Locked-out IP hits fresh target many times
		for (let i = 0; i < MAX_FAILURES_PER_TARGET + 5; i++) {
			expect(isHttpError(await fail(event(db, kv, '1.1.1.1'), 'redirect:innocent'), 429)).toBe(true);
		}
		// Innocent target has zero recorded failures or leases and full budget for another IP
		const row = sqlite
			.prepare("SELECT failures FROM passphrase_attempts WHERE bucket = 't:redirect:innocent'")
			.get();
		expect(row).toBeUndefined();
		expect(
			sqlite
				.prepare("SELECT COUNT(*) AS n FROM passphrase_leases WHERE target_bucket = 't:redirect:innocent'")
				.get()
		).toEqual({ n: 0 });
		for (let i = 0; i < MAX_FAILURES_PER_TARGET; i++) {
			expect(isHttpError(await fail(event(db, kv, `10.1.0.${i}`), 'redirect:innocent'), 403)).toBe(true);
		}

		// Now redirect:innocent is locked; a clean IP hitting it repeatedly must not burn its own IP budget
		for (let i = 0; i < MAX_FAILURES_PER_IP + 5; i++) {
			expect(isHttpError(await fail(event(db, kv, '203.0.113.9'), 'redirect:innocent'), 429)).toBe(true);
		}
		expect(await withPassphraseLimit(event(db, kv, '203.0.113.9'), 'redirect:other', right)).toBe('ok');
	});

	it('hashes client networks with the daily salt so raw IPs are never stored in D1 or KV and IPv6 /64 shares a bucket', async () => {
		await fail(event(db, kv, '203.0.113.42'), 'redirect:a');
		const buckets = (sqlite.prepare('SELECT bucket FROM passphrase_attempts').all() as { bucket: string }[]).map(
			(r) => r.bucket
		);
		expect(buckets.some((b) => b.includes('203.0.113.42'))).toBe(false);
		expect([...kv.store.keys()].some((k) => k.includes('203.0.113.42'))).toBe(false);

		// Two addresses in the same IPv6 /64 share one per-network counter
		for (let i = 0; i < MAX_FAILURES_PER_IP; i++) {
			await fail(event(db, kv, `2001:db8:1:2::${i.toString(16)}`), `redirect:v6-${i}`);
		}
		const e = await withPassphraseLimit(event(db, kv, '2001:db8:1:2::ffff'), 'redirect:other', right).catch(
			(x) => x
		);
		expect(isHttpError(e, 429)).toBe(true);
	});

	it('resets completed target failures on success while preserving other in-flight reservations', async () => {
		for (let i = 0; i < MAX_FAILURES_PER_TARGET - 2; i++) await fail(event(db, kv), 'bio:x');

		// Start one slow wrong attempt and one fast valid attempt concurrently
		let finishWrong!: () => void;
		const slowWrongStarted = new Promise<void>((r) => {
			setTimeout(r, 0);
		});
		const slowWrongPromise = withPassphraseLimit(event(db, kv, '10.0.1.1'), 'bio:x', async () => {
			await new Promise<void>((r) => (finishWrong = r));
			throw error(403, 'Invalid passphrase');
		}).catch((e) => e);
		await slowWrongStarted;

		// Valid login completes while slowWrong is still in flight
		expect(await withPassphraseLimit(event(db, kv, '10.0.1.2'), 'bio:x', right)).toBe('ok');

		// Completed target failures were cleared, while slowWrong's pending lease stays intact
		expect(
			sqlite.prepare("SELECT failures FROM passphrase_attempts WHERE bucket = 't:bio:x'").get()
		).toBeUndefined();
		expect(
			sqlite
				.prepare("SELECT COUNT(*) AS n FROM passphrase_leases WHERE target_bucket = 't:bio:x'")
				.get()
		).toEqual({ n: 1 });

		// At most MAX_FAILURES_PER_TARGET - 1 fresh attempts can run while slowWrong is still in flight
		for (let i = 0; i < MAX_FAILURES_PER_TARGET - 1; i++) {
			expect(isHttpError(await fail(event(db, kv, `10.0.2.${i}`), 'bio:x'), 403)).toBe(true);
		}
		// Next attempt is blocked because 9 failures + 1 active lease === 10
		expect(isHttpError(await fail(event(db, kv, '10.0.2.99'), 'bio:x'), 429)).toBe(true);

		// Once slowWrong finishes with 403, its failure is committed (failures=10, active leases=0)
		finishWrong();
		expect(isHttpError(await slowWrongPromise, 403)).toBe(true);
		expect(
			sqlite.prepare("SELECT failures FROM passphrase_attempts WHERE bucket = 't:bio:x'").get()
		).toEqual({ failures: MAX_FAILURES_PER_TARGET });
		expect(
			sqlite
				.prepare("SELECT COUNT(*) AS n FROM passphrase_leases WHERE target_bucket = 't:bio:x'")
				.get()
		).toEqual({ n: 0 });
	});

	it('self-expires orphaned leases after LEASE_TTL_MS instead of leaking across the 15-minute window', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
		// Seed MAX_FAILURES_PER_TARGET orphaned leases (e.g. from crashed isolates)
		const exp = Date.now() + LEASE_TTL_MS;
		for (let i = 0; i < MAX_FAILURES_PER_TARGET; i++) {
			sqlite
				.prepare('INSERT INTO passphrase_leases (lease_id, target_bucket, ip_bucket, expires_at) VALUES (?, ?, ?, ?)')
				.run(`orphan-${i}`, 't:redirect:orphaned', null, exp);
		}
		// Blocked while leases are unexpired
		const ev = event(db, kv, '10.2.0.1');
		const blocked = await withPassphraseLimit(ev, 'redirect:orphaned', right).catch((e) => e);
		expect(isHttpError(blocked, 429)).toBe(true);
		expect(ev.locals?.retryAfter).toBeLessThanOrEqual(LEASE_TTL_MS / 1000);

		// Once LEASE_TTL_MS passes (well before 15 minutes), capacity is automatically restored
		vi.advanceTimersByTime(LEASE_TTL_MS + 1);
		expect(await withPassphraseLimit(event(db, kv, '10.2.0.1'), 'redirect:orphaned', right)).toBe('ok');
	});

	it('resets the target counter on success without burning IP budget or erasing prior IP failures', async () => {
		for (let i = 0; i < MAX_FAILURES_PER_TARGET - 1; i++) await fail(event(db, kv), 'bio:x');
		// Many successful logins never exhaust IP budget
		for (let i = 0; i < MAX_FAILURES_PER_IP + 5; i++) {
			expect(await withPassphraseLimit(event(db, kv), 'bio:x', right)).toBe('ok');
		}
		expect(
			sqlite.prepare("SELECT * FROM passphrase_attempts WHERE bucket = 't:bio:x'").get()
		).toBeUndefined();
		// Target has full budget again
		for (let i = 0; i < MAX_FAILURES_PER_TARGET - 1; i++) {
			expect(isHttpError(await fail(event(db, kv), 'bio:x'), 403)).toBe(true);
		}
	});

	it('does not count non-403 errors', async () => {
		for (let i = 0; i < MAX_FAILURES_PER_IP + 5; i++) {
			await withPassphraseLimit(event(db, kv), 'redirect:a', notFound).catch(() => {});
		}
		expect(sqlite.prepare('SELECT COUNT(*) AS n FROM passphrase_attempts').get()).toEqual({ n: 0 });
	});

	it('unlocks after the window expires and cleans up expired rows', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
		for (let i = 0; i < MAX_FAILURES_PER_TARGET; i++) {
			await fail(event(db, kv, `10.0.0.${i}`), 'redirect:a');
		}
		expect(isHttpError(await fail(event(db, kv, '3.3.3.3'), 'redirect:a'), 429)).toBe(true);
		vi.advanceTimersByTime(15 * 60 * 1000 + 1);
		expect(await withPassphraseLimit(event(db, kv, '3.3.3.3'), 'redirect:a', right)).toBe('ok');
	});

	it('preserves active IP lockout and Retry-After across UTC midnight salt rotation', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T23:55:00Z'));
		for (let i = 0; i < MAX_FAILURES_PER_IP; i++) {
			expect(isHttpError(await fail(event(db, kv, '198.51.100.50'), `redirect:mid-${i}`), 403)).toBe(true);
		}

		// Cross UTC midnight: 6 minutes later, 9 minutes still remain in the window
		vi.setSystemTime(new Date('2026-12-07T00:01:00Z'));
		const auth = vi.fn(right);
		const ev = event(db, kv, '198.51.100.50');
		const e = await withPassphraseLimit(ev, 'redirect:after-midnight', auth).catch((x) => x);
		expect(isHttpError(e, 429)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
		expect(ev.locals?.retryAfter).toBe(9 * 60);

		// After the original 15-minute window expires (00:10:01Z), the IP unlocks under the new day's salt
		vi.setSystemTime(new Date('2026-12-07T00:10:01Z'));
		expect(await withPassphraseLimit(event(db, kv, '198.51.100.50'), 'redirect:after-midnight', right)).toBe('ok');
		// Day after next purges 2026-12-06 salt so historical hashes are no longer linkable
		vi.setSystemTime(new Date('2026-12-08T01:00:00Z'));
		await fail(event(db, kv, '198.51.100.50'), 'redirect:day3');
		const saltDays = (sqlite.prepare('SELECT day FROM passphrase_salts ORDER BY day').all() as { day: string }[]).map(
			(r) => r.day
		);
		expect(saltDays).toEqual(['2026-12-07', '2026-12-08']);
	});

	it('carries partial IP failure counts across UTC midnight so callers cannot double their budget at 00:00 UTC', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T23:55:00Z'));
		for (let i = 0; i < MAX_FAILURES_PER_IP - 5; i++) {
			expect(isHttpError(await fail(event(db, kv, '198.51.100.51'), `redirect:pre-${i}`), 403)).toBe(true);
		}

		vi.setSystemTime(new Date('2026-12-07T00:01:00Z'));
		for (let i = 0; i < 5; i++) {
			expect(isHttpError(await fail(event(db, kv, '198.51.100.51'), `redirect:post-${i}`), 403)).toBe(true);
		}
		const auth = vi.fn(right);
		const e = await withPassphraseLimit(event(db, kv, '198.51.100.51'), 'redirect:post-cap', auth).catch((x) => x);
		expect(isHttpError(e, 429)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
	});

	it('enforces one combined IP cap atomically when pre-midnight and post-midnight requests overlap', async () => {
		vi.useFakeTimers();
		const auth = vi.fn(async () => {
			throw error(403, 'Invalid passphrase');
		});

		// Interleave 25 pre-midnight (23:59:59Z) and 25 post-midnight (00:00:01Z) requests for the same IP
		const calls: Promise<unknown>[] = [];
		for (let i = 0; i < 25; i++) {
			vi.setSystemTime(new Date('2026-12-06T23:59:59Z'));
			calls.push(
				withPassphraseLimit(event(db, kv, '198.51.100.77'), `redirect:pre-race-${i}`, auth).catch((e) => e)
			);
			vi.setSystemTime(new Date('2026-12-07T00:00:01Z'));
			calls.push(
				withPassphraseLimit(event(db, kv, '198.51.100.77'), `redirect:post-race-${i}`, auth).catch((e) => e)
			);
		}
		const results = await Promise.all(calls);
		expect(auth).toHaveBeenCalledTimes(MAX_FAILURES_PER_IP);
		expect(results.filter((e) => isHttpError(e, 403))).toHaveLength(MAX_FAILURES_PER_IP);
		expect(results.filter((e) => isHttpError(e, 429))).toHaveLength(50 - MAX_FAILURES_PER_IP);
	});

	it('keeps counting yesterday’s bucket past 00:15 UTC when a pre-midnight attempt settles after midnight', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T23:59:50Z'));
		for (let i = 0; i < MAX_FAILURES_PER_IP - 1; i++) {
			expect(isHttpError(await fail(event(db, kv, '198.51.100.88'), `redirect:late-${i}`), 403)).toBe(true);
		}
		// Start final pre-midnight attempt that settles at 00:02:00Z (extending/creating active failure past 00:15Z)
		let finishLate!: () => void;
		let markLateStarted!: () => void;
		const lateStarted = new Promise<void>((r) => (markLateStarted = r));
		const latePromise = withPassphraseLimit(event(db, kv, '198.51.100.88'), 'redirect:late-final', async () => {
			markLateStarted();
			await new Promise<void>((r) => (finishLate = r));
			throw error(403, 'Invalid passphrase');
		}).catch((e) => e);
		await lateStarted;

		// Force the previous window to expire before settlement so settlement (within the 60s lease TTL at 00:00:30Z) opens a new 15m window ending 00:15:30Z
		sqlite.prepare("UPDATE passphrase_attempts SET reset_at = ? WHERE bucket LIKE 'ip:2026-12-06:%'").run(
			Date.parse('2026-12-07T00:00:10Z')
		);
		vi.setSystemTime(new Date('2026-12-07T00:00:30Z'));
		finishLate();
		expect(isHttpError(await latePromise, 403)).toBe(true);

		// At 00:15:10Z (past 00:15 UTC), the settled failure on 2026-12-06 is STILL counted against the cap
		vi.setSystemTime(new Date('2026-12-07T00:15:10Z'));
		sqlite
			.prepare("UPDATE passphrase_attempts SET failures = ? WHERE bucket LIKE 'ip:2026-12-06:%'")
			.run(MAX_FAILURES_PER_IP);
		const auth = vi.fn(right);
		const e = await withPassphraseLimit(event(db, kv, '198.51.100.88'), 'redirect:past-0015', auth).catch((x) => x);
		expect(isHttpError(e, 429)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
	});

	it('fails closed with 503 without calling authenticate when D1 throttle storage fails, and never logs raw IPs or targets', async () => {
		const brokenDb = {
			prepare: () => ({
				bind: () => ({
					first: async () => Promise.reject(new Error('no such table: passphrase_attempts')),
					run: async () => Promise.reject(new Error('no such table: passphrase_attempts'))
				})
			}),
			batch: async () => Promise.reject(new Error('no such table: passphrase_leases'))
		} as unknown as D1Database;
		const auth = vi.fn(right);
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const e = await withPassphraseLimit(event(brokenDb, kv, '198.51.100.9'), 'redirect:secretcode', auth).catch(
			(x) => x
		);
		expect(isHttpError(e, 503)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
		const logged = errSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
		expect(logged).toContain('passphrase_limit_error');
		expect(logged).not.toContain('198.51.100.9');
		expect(logged).not.toContain('redirect:secretcode');
	});

	it('fails closed with 503 when D1 settlement fails on success or 403', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const realBatch = db.batch.bind(db);
		let batchCalls = 0;
		const flakyDb = {
			prepare: db.prepare.bind(db),
			batch: async (stmts: D1PreparedStatement[]) => {
				batchCalls++;
				// Call 1 (admission) succeeds; call 2 (settlement) fails
				if (batchCalls === 2) throw new Error('D1 settlement outage');
				return realBatch(stmts);
			}
		} as unknown as D1Database;

		const okErr = await withPassphraseLimit(event(flakyDb, kv, '198.51.100.10'), 'redirect:settle-ok', right).catch(
			(x) => x
		);
		expect(isHttpError(okErr, 503)).toBe(true);

		batchCalls = 0;
		const failErr = await withPassphraseLimit(
			event(flakyDb, kv, '198.51.100.11'),
			'redirect:settle-fail',
			wrong
		).catch((x) => x);
		expect(isHttpError(failErr, 503)).toBe(true);
		errSpy.mockRestore();
	});

	it('refuses to run authenticate if admission took longer than LEASE_TTL_MS', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const realBatch = db.batch.bind(db);
		const slowDb = {
			prepare: db.prepare.bind(db),
			batch: async (stmts: D1PreparedStatement[]) => {
				const out = await realBatch(stmts);
				// Simulate a delayed D1 admission response past LEASE_TTL_MS
				vi.advanceTimersByTime(LEASE_TTL_MS + 5);
				return out;
			}
		} as unknown as D1Database;
		const auth = vi.fn(right);
		const e = await withPassphraseLimit(event(slowDb, kv, '198.51.100.12'), 'redirect:stale-lease', auth).catch(
			(x) => x
		);
		expect(isHttpError(e, 503)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
		errSpy.mockRestore();
	});

	it('replaying a committed success batch does not erase newer failures', async () => {
		const realBatch = db.batch.bind(db);
		let capturedSuccessBatch: D1PreparedStatement[] | null = null;
		let batchIndex = 0;
		const spyDb = {
			prepare: db.prepare.bind(db),
			batch: async (stmts: D1PreparedStatement[]) => {
				batchIndex++;
				// Calls 1-2 belong to fail(); call 3 is admission for right(); call 4 is settleSuccess()
				if (batchIndex === 4) capturedSuccessBatch = stmts;
				return realBatch(stmts);
			}
		} as unknown as D1Database;

		await fail(event(spyDb, kv, '198.51.100.13'), 'redirect:replay');
		expect(await withPassphraseLimit(event(spyDb, kv, '198.51.100.13'), 'redirect:replay', right)).toBe('ok');
		expect(capturedSuccessBatch).not.toBeNull();

		// Record a fresh failure after the valid login
		expect(isHttpError(await fail(event(spyDb, kv, '198.51.100.14'), 'redirect:replay'), 403)).toBe(true);
		// Replay the earlier success settlement batch
		await realBatch(capturedSuccessBatch!);
		// The newer failure must still be intact
		expect(
			sqlite.prepare("SELECT failures FROM passphrase_attempts WHERE bucket = 't:redirect:replay'").get()
		).toEqual({ failures: 1 });
	});

	it('two concurrent valid logins cannot double-subtract or erase failures recorded after admission', async () => {
		// Seed 3 prior failures
		for (let i = 0; i < 3; i++) {
			expect(isHttpError(await fail(event(db, kv, `10.5.0.${i}`), 'redirect:snap'), 403)).toBe(true);
		}
		// Admit TWO valid logins concurrently while failures === 3
		let finishA!: () => void;
		let finishB!: () => void;
		let markA!: () => void;
		let markB!: () => void;
		const startedA = new Promise<void>((r) => (markA = r));
		const startedB = new Promise<void>((r) => (markB = r));
		const validA = withPassphraseLimit(event(db, kv, '10.5.1.1'), 'redirect:snap', async () => {
			markA();
			await new Promise<void>((r) => (finishA = r));
			return 'ok-a';
		});
		const validB = withPassphraseLimit(event(db, kv, '10.5.1.2'), 'redirect:snap', async () => {
			markB();
			await new Promise<void>((r) => (finishB = r));
			return 'ok-b';
		});
		await Promise.all([startedA, startedB]);

		// While both valid logins are in flight, 2 newer failures commit (failures: 3 -> 5)
		expect(isHttpError(await fail(event(db, kv, '10.5.1.3'), 'redirect:snap'), 403)).toBe(true);
		expect(isHttpError(await fail(event(db, kv, '10.5.1.4'), 'redirect:snap'), 403)).toBe(true);

		// Both valid logins settle: monotonic cleared_seq advances only to 3 (not 6!), leaving 2 active failures
		finishA();
		expect(await validA).toBe('ok-a');
		finishB();
		expect(await validB).toBe('ok-b');

		const row = sqlite
			.prepare("SELECT failures, cleared_seq FROM passphrase_attempts WHERE bucket = 't:redirect:snap'")
			.get() as { failures: number; cleared_seq: number };
		expect(row.failures - row.cleared_seq).toBe(2);

		// Only 8 more failures are needed to reach the 10-failure lockout cap
		for (let i = 0; i < MAX_FAILURES_PER_TARGET - 2; i++) {
			expect(isHttpError(await fail(event(db, kv, `10.5.2.${i}`), 'redirect:snap'), 403)).toBe(true);
		}
		expect(isHttpError(await fail(event(db, kv, '10.5.2.99'), 'redirect:snap'), 429)).toBe(true);
	});

	it('an older valid login settling after a window rolls over does not clear failures in the replacement window', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
		for (let i = 0; i < 3; i++) {
			expect(isHttpError(await fail(event(db, kv, `10.7.0.${i}`), 'redirect:roll'), 403)).toBe(true);
		}

		// Advance to 5s before the 15-minute window expires and admit a valid login
		vi.setSystemTime(new Date('2026-12-06T12:14:55Z'));
		let finishValid!: () => void;
		let markStarted!: () => void;
		const started = new Promise<void>((r) => (markStarted = r));
		const validPromise = withPassphraseLimit(event(db, kv, '10.7.1.1'), 'redirect:roll', async () => {
			markStarted();
			await new Promise<void>((r) => (finishValid = r));
			return 'ok';
		});
		await started;

		// Window expires 6s later (lease is still unexpired within its 60s TTL), and a new window records 2 failures
		vi.setSystemTime(new Date('2026-12-06T12:15:01Z'));
		expect(isHttpError(await fail(event(db, kv, '10.7.1.2'), 'redirect:roll'), 403)).toBe(true);
		expect(isHttpError(await fail(event(db, kv, '10.7.1.3'), 'redirect:roll'), 403)).toBe(true);

		// The pre-rollover valid login settles: its admitted_window_id does not match the new window, so both new failures stay intact
		finishValid();
		expect(await validPromise).toBe('ok');
		const row = sqlite
			.prepare("SELECT failures, cleared_seq FROM passphrase_attempts WHERE bucket = 't:redirect:roll'")
			.get() as { failures: number; cleared_seq: number };
		expect(row.failures - row.cleared_seq).toBe(2);
	});

	it('an older in-flight valid login cannot clear a replacement counter recreated in the same millisecond', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T12:00:00.000Z'));
		expect(isHttpError(await fail(event(db, kv, '10.8.0.1'), 'redirect:samems'), 403)).toBe(true);

		// Admit valid login A at the exact same millisecond while failures === 1
		let finishA!: () => void;
		let markA!: () => void;
		const startedA = new Promise<void>((r) => (markA = r));
		const validA = withPassphraseLimit(event(db, kv, '10.8.0.2'), 'redirect:samems', async () => {
			markA();
			await new Promise<void>((r) => (finishA = r));
			return 'ok-a';
		});
		await startedA;

		// Another valid login clears & deletes the counter, and a fresh failure recreates it at the SAME millisecond (identical reset_at)
		expect(await withPassphraseLimit(event(db, kv, '10.8.0.3'), 'redirect:samems', right)).toBe('ok');
		expect(isHttpError(await fail(event(db, kv, '10.8.0.4'), 'redirect:samems'), 403)).toBe(true);

		// Now older login A settles: replacement counter has a distinct window_id, so the new failure must survive
		finishA();
		expect(await validA).toBe('ok-a');
		const row = sqlite
			.prepare("SELECT failures, cleared_seq FROM passphrase_attempts WHERE bucket = 't:redirect:samems'")
			.get() as { failures: number; cleared_seq: number };
		expect(row.failures - row.cleared_seq).toBe(1);
	});

	it('rejects leases that expire while a settlement batch is waiting in D1 (database-side clock)', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const realBatch = db.batch.bind(db);

		const makeDelayedSettleDb = () => {
			let calls = 0;
			return {
				prepare: db.prepare.bind(db),
				batch: async (stmts: D1PreparedStatement[]) => {
					calls++;
					// Call 1 = admission; call 2 = settlement — advance clock AFTER Worker sent settlement batch
					if (calls === 2) vi.advanceTimersByTime(LEASE_TTL_MS + 1);
					return realBatch(stmts);
				}
			} as unknown as D1Database;
		};

		// Seed 1 prior failure so we verify expired success settlement does NOT clear it
		expect(isHttpError(await fail(event(db, kv, '10.9.0.0'), 'redirect:exp-ok'), 403)).toBe(true);
		const okErr = await withPassphraseLimit(
			event(makeDelayedSettleDb(), kv, '10.9.0.1'),
			'redirect:exp-ok',
			right
		).catch((x) => x);
		expect(isHttpError(okErr, 503)).toBe(true);
		expect(
			sqlite.prepare("SELECT failures, cleared_seq FROM passphrase_attempts WHERE bucket = 't:redirect:exp-ok'").get()
		).toEqual({ failures: 1, cleared_seq: 0 });

		const failErr = await withPassphraseLimit(
			event(makeDelayedSettleDb(), kv, '10.9.0.2'),
			'redirect:exp-fail',
			wrong
		).catch((x) => x);
		expect(isHttpError(failErr, 503)).toBe(true);
		expect(
			sqlite.prepare("SELECT * FROM passphrase_attempts WHERE bucket = 't:redirect:exp-fail'").get()
		).toBeUndefined();
		errSpy.mockRestore();
	});

	it('refuses to run authenticate with 503 if the lease was removed from D1 before verification', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const realBatch = db.batch.bind(db);
		const vanishingLeaseDb = {
			prepare: db.prepare.bind(db),
			batch: async (stmts: D1PreparedStatement[]) => {
				const out = await realBatch(stmts);
				// Remove the lease immediately after admission, before pre-bcrypt check
				sqlite.prepare('DELETE FROM passphrase_leases').run();
				return out;
			}
		} as unknown as D1Database;
		const auth = vi.fn(right);
		const e = await withPassphraseLimit(
			event(vanishingLeaseDb, kv, '10.9.0.3'),
			'redirect:vanished-lease',
			auth
		).catch((x) => x);
		expect(isHttpError(e, 503)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
		errSpy.mockRestore();
	});

	it('refuses to run authenticate with 503 if the D1 pre-check response arrives after the lease deadline', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const realPrepare = db.prepare.bind(db);
		const delayedPrecheckDb = {
			batch: db.batch.bind(db),
			prepare: (sql: string) => {
				const stmt = realPrepare(sql);
				if (/SELECT l\.expires_at/.test(sql)) {
					const origBind = stmt.bind.bind(stmt);
					stmt.bind = (...args: unknown[]) => {
						const bound = origBind(...args);
						const origFirst = bound.first.bind(bound);
						bound.first = async <T = unknown>() => {
							const res = await origFirst<T>();
							// D1 returned while lease was valid, but response reached Worker after deadline
							vi.advanceTimersByTime(LEASE_TTL_MS + 10);
							return res;
						};
						return bound;
					};
				}
				return stmt;
			}
		} as unknown as D1Database;

		const auth = vi.fn(right);
		const e = await withPassphraseLimit(
			event(delayedPrecheckDb, kv, '10.9.0.5'),
			'redirect:stale-precheck',
			auth
		).catch((x) => x);
		expect(isHttpError(e, 503)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
		errSpy.mockRestore();
	});

	it('does not delete a cleared target counter if success settlement fails due to an expired or missing lease', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		// Seed a row where failures <= cleared_seq under a different window_id
		sqlite
			.prepare(
				"INSERT INTO passphrase_attempts (bucket, window_id, failures, cleared_seq, reset_at) VALUES ('t:redirect:unguarded', 'other-win', 1, 1, ?)"
			)
			.run(Date.now() + 900_000);

		const e = await withPassphraseLimit(event(db, kv, '10.9.0.6'), 'redirect:unguarded', async () => {
			// Remove lease before settlement so settled_at cannot be stamped
			sqlite.prepare('DELETE FROM passphrase_leases').run();
			return 'ok';
		}).catch((x) => x);
		expect(isHttpError(e, 503)).toBe(true);
		// Row must NOT have been deleted by an unguarded DELETE
		expect(
			sqlite.prepare("SELECT window_id FROM passphrase_attempts WHERE bucket = 't:redirect:unguarded'").get()
		).toEqual({ window_id: 'other-win' });
		errSpy.mockRestore();
	});

	it('stays fail-closed with 503 across repeated attempts while salt cleanup is failing', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
		sqlite
			.prepare("INSERT INTO passphrase_salts (day, salt) VALUES ('2026-12-01', 'expired-salt')")
			.run();
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const realPrepare = db.prepare.bind(db);
		const brokenCleanupDb = {
			batch: db.batch.bind(db),
			prepare: (sql: string) => {
				if (/DELETE FROM passphrase_salts/.test(sql)) {
					return {
						run: async () => Promise.reject(new Error('D1 delete failed')),
						_exec: () => {
							throw new Error('D1 delete failed');
						}
					};
				}
				return realPrepare(sql);
			}
		} as unknown as D1Database;
		const auth = vi.fn(right);
		for (let i = 0; i < 3; i++) {
			const e = await withPassphraseLimit(
				event(brokenCleanupDb, kv, '10.9.0.4'),
				'redirect:salt-cleanup-fail',
				auth
			).catch((x) => x);
			expect(isHttpError(e, 503)).toBe(true);
		}
		expect(auth).not.toHaveBeenCalled();
		// Even if today and yesterday salts were already present, admission still fails closed when cleanup fails
		sqlite
			.prepare(
				`INSERT INTO passphrase_salts (day, salt) VALUES ('2026-12-05', '${'a'.repeat(64)}'), ('2026-12-06', '${'b'.repeat(64)}')`
			)
			.run();
		const e4 = await withPassphraseLimit(
			event(brokenCleanupDb, kv, '10.9.0.4'),
			'redirect:salt-cleanup-fail',
			auth
		).catch((x) => x);
		expect(isHttpError(e4, 503)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
		errSpy.mockRestore();
	});

	it('returns 503 (not 429) if D1 fails while computing Retry-After for a locked bucket', async () => {
		for (let i = 0; i < MAX_FAILURES_PER_TARGET; i++) {
			expect(isHttpError(await fail(event(db, kv, `10.10.0.${i}`), 'redirect:retryfail'), 403)).toBe(true);
		}
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const realPrepare = db.prepare.bind(db);
		const flakyDb = {
			batch: db.batch.bind(db),
			prepare: (sql: string) => {
				if (/AS target_failures/.test(sql)) {
					return {
						bind: () => ({
							first: async () => Promise.reject(new Error('D1 read outage')),
							all: async () => Promise.reject(new Error('D1 read outage')),
							_exec: () => {
								throw new Error('D1 read outage');
							}
						})
					};
				}
				return realPrepare(sql);
			}
		} as unknown as D1Database;

		const e = await withPassphraseLimit(event(flakyDb, kv, '10.10.1.1'), 'redirect:retryfail', right).catch(
			(x) => x
		);
		expect(isHttpError(e, 503)).toBe(true);
		errSpy.mockRestore();
	});

	it('fails closed with 503 if a lease is pruned while verification is in flight (both success and 403)', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

		const okErr = await withPassphraseLimit(event(db, kv, '10.6.0.1'), 'redirect:pruned-ok', async () => {
			// Simulate lease pruned after expiry while bcrypt was running
			sqlite.prepare('DELETE FROM passphrase_leases').run();
			return 'ok';
		}).catch((x) => x);
		expect(isHttpError(okErr, 503)).toBe(true);

		const failErr = await withPassphraseLimit(event(db, kv, '10.6.0.2'), 'redirect:pruned-fail', async () => {
			sqlite.prepare('DELETE FROM passphrase_leases').run();
			throw error(403, 'Invalid passphrase');
		}).catch((x) => x);
		expect(isHttpError(failErr, 503)).toBe(true);
		errSpy.mockRestore();
	});

	it('enforces the shared fallback network cap when CF-Connecting-IP is missing', async () => {
		for (let i = 0; i < MAX_FAILURES_PER_IP; i++) {
			expect(isHttpError(await fail(event(db, kv, null), `redirect:t${i}`), 403)).toBe(true);
		}
		const auth = vi.fn(right);
		const e = await withPassphraseLimit(event(db, kv, null), 'redirect:fresh', auth).catch((x) => x);
		expect(isHttpError(e, 429)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
		// Clients with a real CF-Connecting-IP are unaffected by the fallback bucket
		expect(await withPassphraseLimit(event(db, kv, '203.0.113.55'), 'redirect:fresh', right)).toBe('ok');
	});

	it('refreshes stale UTC-day buckets when D1 clock crosses the coverage boundary during admission, and fails closed with 503 if still stale', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T23:44:50Z'));
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const realBatch = db.batch.bind(db);

		// First admission batch runs after D1 clock crosses 23:45:00Z -> stale_buckets -> refreshes with [today, tomorrow] -> admitted!
		let batchCall = 0;
		const crossedBoundaryDb = {
			prepare: db.prepare.bind(db),
			batch: async (stmts: D1PreparedStatement[]) => {
				batchCall++;
				if (batchCall === 1) vi.setSystemTime(new Date('2026-12-06T23:45:05Z'));
				return realBatch(stmts);
			}
		} as unknown as D1Database;
		expect(await withPassphraseLimit(event(crossedBoundaryDb, kv, '198.51.100.70'), 'redirect:refresh-ok', right)).toBe(
			'ok'
		);

		// If D1 clock jumps past coverage on BOTH attempts, admission fails closed with 503 without calling authenticate
		vi.setSystemTime(new Date('2026-12-06T23:44:50Z'));
		let jumpCalls = 0;
		const alwaysStaleDb = {
			prepare: db.prepare.bind(db),
			batch: async (stmts: D1PreparedStatement[]) => {
				jumpCalls++;
				if (jumpCalls === 1) vi.setSystemTime(new Date('2026-12-06T23:45:05Z'));
				if (jumpCalls === 2) vi.setSystemTime(new Date('2026-12-07T00:15:05Z'));
				return realBatch(stmts);
			}
		} as unknown as D1Database;
		const auth = vi.fn(right);
		const staleErr = await withPassphraseLimit(
			event(alwaysStaleDb, kv, '198.51.100.71'),
			'redirect:still-stale',
			auth
		).catch((x) => x);
		expect(isHttpError(staleErr, 503)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
		errSpy.mockRestore();
	});

	it('admits cleanly at the exact 23:45:00.000 UTC cutover and refreshes when D1 clock is earlier than Worker clock', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-12-06T23:45:00.000Z'));
		expect(await withPassphraseLimit(event(db, kv, '198.51.100.75'), 'redirect:exact-2345', right)).toBe('ok');

		// Simulate Worker clock ahead of D1 clock (Worker at 23:45:05Z, D1 still at 23:44:50Z) -> lower bound triggers refresh!
		vi.setSystemTime(new Date('2026-12-06T23:45:05.000Z'));
		const realBatch = db.batch.bind(db);
		let calls = 0;
		const skewedAheadDb = {
			prepare: db.prepare.bind(db),
			batch: async (stmts: D1PreparedStatement[]) => {
				calls++;
				if (calls === 1) vi.setSystemTime(new Date('2026-12-06T23:44:50.000Z'));
				return realBatch(stmts);
			}
		} as unknown as D1Database;
		expect(await withPassphraseLimit(event(skewedAheadDb, kv, '198.51.100.76'), 'redirect:skew-back', right)).toBe(
			'ok'
		);
		expect(calls).toBe(3); // 1 rejected (dbNow < validFromMs), 2 retried & admitted, 3 settleSuccess
	});

	it('normalizes equivalent hex and mixed IPv4-embedded IPv6 literals to the same /64 bucket', async () => {
		const { networkKey } = await import('$server/creation-limits');
		expect(networkKey('2001:db8:1::192.0.2.1')).toBe(networkKey('2001:db8:1:0:0:0:c000:0201'));
		expect(networkKey('::1:2:3:192.0.2.1')).toBe(networkKey('0:0:0:1:2:3:c000:0201'));
		expect(networkKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
		expect(networkKey('0:0:0:0:0:ffff:cb00:7107')).toBe('203.0.113.7');

		for (let i = 0; i < MAX_FAILURES_PER_IP; i++) {
			const ip = i % 2 === 0 ? '2001:db8:abcd::192.0.2.1' : '2001:db8:abcd:0:0:0:c000:0201';
			expect(isHttpError(await fail(event(db, kv, ip), `redirect:v6mix-${i}`), 403)).toBe(true);
		}
		const e = await withPassphraseLimit(
			event(db, kv, '2001:db8:abcd:0::192.0.2.99'),
			'redirect:v6mix-over',
			right
		).catch((x) => x);
		expect(isHttpError(e, 429)).toBe(true);
	});

	it('enforces the network cap when a pending post-00:15 request races a lagging isolate creating yesterday’s salt', async () => {
		vi.useFakeTimers();
		// Fresh DB with NO yesterday salt yet; Worker A's clock is 00:16 UTC on 2026-12-07
		vi.setSystemTime(new Date('2026-12-07T00:16:00.000Z'));
		const realBatch = db.batch.bind(db);
		let raced = false;
		const racingDb = {
			prepare: db.prepare.bind(db),
			batch: async (stmts: D1PreparedStatement[]) => {
				if (!raced) {
					raced = true;
					// Before Worker A's admission hits D1, a lagging isolate settles 30 failures under 2026-12-06's salt
					vi.setSystemTime(new Date('2026-12-06T23:59:50.000Z'));
					for (let i = 0; i < MAX_FAILURES_PER_IP; i++) {
						expect(isHttpError(await fail(event(db, kv, '198.51.100.91'), `redirect:lag-${i}`), 403)).toBe(true);
					}
					// D1 clock is 00:05:00Z when Worker A's admission executes
					vi.setSystemTime(new Date('2026-12-07T00:05:00.000Z'));
				}
				return realBatch(stmts);
			}
		} as unknown as D1Database;

		const auth = vi.fn(right);
		const e = await withPassphraseLimit(event(racingDb, kv, '198.51.100.91'), 'redirect:post-0015-race', auth).catch(
			(x) => x
		);
		expect(isHttpError(e, 429)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
	});

	it('does not return a false 429 at 23:45 UTC when the D1 clock ticks from 23:44:59.999 to 23:45:00.000 between admission and classification', async () => {
		vi.useFakeTimers();
		// Worker clock is 23:45:00.000Z (selects [23:45:00.000, next 00:15:00.000))
		vi.setSystemTime(new Date('2026-12-06T23:45:00.000Z'));
		let tickAtBoundary = true;
		const realBatch = db.batch.bind(db);
		const boundaryTickDb = {
			prepare: db.prepare.bind(db),
			batch: async (stmts: D1PreparedStatement[]) => {
				if (tickAtBoundary) {
					tickAtBoundary = false;
					// INSERT sees 23:44:59.999 (below validFromMs); final classifier statement sees 23:45:00.000
					const results: D1Result[] = [];
					vi.setSystemTime(new Date('2026-12-06T23:44:59.999Z'));
					for (let i = 0; i < stmts.length; i++) {
						if (i === stmts.length - 1) vi.setSystemTime(new Date('2026-12-06T23:45:00.000Z'));
						const [res] = await realBatch([stmts[i]]);
						results.push(res);
					}
					return results;
				}
				return realBatch(stmts);
			}
		} as unknown as D1Database;

		expect(
			await withPassphraseLimit(event(boundaryTickDb, kv, '198.51.100.92'), 'redirect:no-false-429', right)
		).toBe('ok');
	});

	it('fails closed with 503 when the D1 binding lacks batch()', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const partialDb = { prepare: db.prepare.bind(db) } as unknown as D1Database;
		const auth = vi.fn(right);
		const e = await withPassphraseLimit(event(partialDb, kv, '198.51.100.93'), 'redirect:no-batch', auth).catch(
			(x) => x
		);
		expect(isHttpError(e, 503)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
		errSpy.mockRestore();
	});

	it('accepts a valid lease even when the Worker wall clock is 61 seconds ahead of D1', async () => {
		const baseMs = Date.parse('2026-12-06T12:00:00.000Z');
		// Keep D1 clock fixed at baseMs while Worker Date.now() is 61s ahead
		sqlite.function('unixepoch', (arg: unknown) =>
			arg === 'subsec' ? baseMs / 1000 : Math.floor(baseMs / 1000)
		);
		vi.useFakeTimers();
		vi.setSystemTime(baseMs + LEASE_TTL_MS + 1000);
		expect(await withPassphraseLimit(event(db, kv, '198.51.100.94'), 'redirect:clock-skew-ok', right)).toBe('ok');
	});

	it('fails closed with 503 if the lease precheck returns malformed non-integer timestamps', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const realPrepare = db.prepare.bind(db);
		const malformedPrecheckDb = {
			batch: db.batch.bind(db),
			prepare: (sql: string) => {
				const stmt = realPrepare(sql);
				if (/SELECT l\.expires_at/.test(sql)) {
					const origBind = stmt.bind.bind(stmt);
					stmt.bind = (...args: unknown[]) => {
						const bound = origBind(...args);
						bound.first = async <T = unknown>() => ({ db_now: Date.now() } as unknown as T);
						return bound;
					};
				}
				return stmt;
			}
		} as unknown as D1Database;
		const auth = vi.fn(right);
		const e = await withPassphraseLimit(
			event(malformedPrecheckDb, kv, '198.51.100.95'),
			'redirect:malformed-precheck',
			auth
		).catch((x) => x);
		expect(isHttpError(e, 503)).toBe(true);
		expect(auth).not.toHaveBeenCalled();
		errSpy.mockRestore();
	});

	it('fails closed with 503 when lease settlement returns malformed or mismatched D1 results', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const realBatch = db.batch.bind(db);
		const makeBadSettleDb = (overrideLast: unknown) => {
			let calls = 0;
			return {
				prepare: db.prepare.bind(db),
				batch: async (stmts: D1PreparedStatement[]) => {
					calls++;
					const out = await realBatch(stmts);
					if (calls === 2) {
						return [...out.slice(0, -1), overrideLast as D1Result];
					}
					return out;
				}
			} as unknown as D1Database;
		};

		const badOk1 = await withPassphraseLimit(
			event(makeBadSettleDb({ success: true, results: [{ lease_id: 'other-lease' }] }), kv, '198.51.100.96'),
			'redirect:bad-settle-1',
			right
		).catch((x) => x);
		expect(isHttpError(badOk1, 503)).toBe(true);

		const badFail = await withPassphraseLimit(
			event(makeBadSettleDb({ success: false, results: [{}] }), kv, '198.51.100.97'),
			'redirect:bad-settle-2',
			wrong
		).catch((x) => x);
		expect(isHttpError(badFail, 503)).toBe(true);

		// Null settlement batch, sparse batch, array-like results, and non-hex salts all fail closed with 503
		const nullSettleDb = {
			prepare: db.prepare.bind(db),
			batch: async (stmts: D1PreparedStatement[]) => {
				if (stmts.length === 4) return null as unknown as D1Result[];
				return realBatch(stmts);
			}
		} as unknown as D1Database;
		const badNull = await withPassphraseLimit(
			event(nullSettleDb, kv, '198.51.100.98'),
			'redirect:bad-settle-null',
			right
		).catch((x) => x);
		expect(isHttpError(badNull, 503)).toBe(true);

		const badSaltDb = {
			batch: db.batch.bind(db),
			prepare: (sql: string) => {
				if (/SELECT salt FROM passphrase_salts/.test(sql)) {
					return { bind: () => ({ first: async () => ({ salt: 123 }) }) };
				}
				return db.prepare(sql);
			}
		} as unknown as D1Database;
		const badSalt = await withPassphraseLimit(
			event(badSaltDb, kv, '198.51.100.99'),
			'redirect:bad-salt',
			right
		).catch((x) => x);
		expect(isHttpError(badSalt, 503)).toBe(true);
		errSpy.mockRestore();
	});

	it('propagates D1 lease-cleanup failure as 503 when authenticate throws a non-403 error', async () => {
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const realPrepare = db.prepare.bind(db);
		const brokenDeleteDb = {
			batch: db.batch.bind(db),
			prepare: (sql: string) => {
				if (/DELETE FROM passphrase_leases WHERE lease_id = \?1$/.test(sql)) {
					return { bind: () => ({ run: async () => Promise.reject(new Error('D1 delete outage')) }) };
				}
				return realPrepare(sql);
			}
		} as unknown as D1Database;

		const e = await withPassphraseLimit(event(brokenDeleteDb, kv, '198.51.100.72'), 'redirect:cleanup-503', () =>
			Promise.reject(new Error('unexpected bcrypt failure'))
		).catch((x) => x);
		expect(isHttpError(e, 503)).toBe(true);
		errSpy.mockRestore();
	});
});
