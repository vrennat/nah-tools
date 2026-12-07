import { describe, it, expect, vi, beforeEach } from 'vitest';
import { isHttpError } from '@sveltejs/kit';
import { migratedDb } from '$server/sqlite-d1';

vi.mock('$server/auth', () => ({
	verifyPassphrase: vi.fn(async (pass: string, hash: string) => pass === hash)
}));

import { authenticateRedirect, createLink } from '$server/db';
import { authenticateProfile } from '$server/bio-db';
import { MAX_FAILURES_PER_TARGET } from '$server/passphrase-limit';

function fakeKV() {
	const store = new Map<string, string>();
	return {
		store,
		get: async (k: string, type?: string) => {
			if (!store.has(k)) return null;
			const v = store.get(k)!;
			return type === 'json' ? JSON.parse(v) : v;
		},
		put: async (k: string, v: string) => void store.set(k, v),
		delete: async (k: string) => void store.delete(k)
	};
}

let db: D1Database;
let sqlite: import('node:sqlite').DatabaseSync;
let kv: ReturnType<typeof fakeKV>;

beforeEach(async () => {
	({ db, sqlite } = migratedDb());
	kv = fakeKV();
	await createLink(db, 'abc123', 'https://example.com/', 'secret', { customAlias: 'promo' });
});

const event = (ip: string) => ({
	platform: { env: { DB: db, KV: kv } } as unknown as App.Platform,
	request: new Request('http://x/', { headers: { 'cf-connecting-ip': ip } }),
	locals: {} as App.Locals
});

describe('authenticateRedirect throttling', () => {
	it('shares one counter between a short code and its alias', async () => {
		for (let i = 0; i < MAX_FAILURES_PER_TARGET; i++) {
			const name = i % 2 ? 'promo' : 'abc123';
			const e = await authenticateRedirect(db, name, 'wrong', event(`10.0.0.${i}`)).catch((x) => x);
			expect(isHttpError(e, 403)).toBe(true);
		}
		for (const name of ['abc123', 'promo']) {
			const e = await authenticateRedirect(db, name, 'secret', event('9.9.9.9')).catch((x) => x);
			expect(isHttpError(e, 429)).toBe(true);
		}
		const targetBuckets = (
			sqlite.prepare("SELECT bucket FROM passphrase_attempts WHERE bucket LIKE 't:%'").all() as {
				bucket: string;
			}[]
		).map((r) => r.bucket);
		expect(targetBuckets).toEqual(['t:redirect:abc123']);
	});

	it('success via the alias resets the counter used by the code', async () => {
		await authenticateRedirect(db, 'abc123', 'wrong', event('1.1.1.1')).catch(() => {});
		await authenticateRedirect(db, 'promo', 'secret', event('1.1.1.1'));
		const row = sqlite
			.prepare("SELECT * FROM passphrase_attempts WHERE bucket = 't:redirect:abc123'")
			.get();
		expect(row).toBeUndefined();
	});

	it('unknown codes 404 without being counted', async () => {
		const e = await authenticateRedirect(db, 'nope', 'x', event('1.1.1.1')).catch((x) => x);
		expect(isHttpError(e, 404)).toBe(true);
		expect(sqlite.prepare('SELECT COUNT(*) AS n FROM passphrase_attempts').get()).toEqual({ n: 0 });
	});

	it('returns sanitized 503 when D1 lookup fails in authenticateRedirect or authenticateProfile', async () => {
		const brokenDb = {
			prepare: () => ({
				bind: () => ({
					first: async () => Promise.reject(new Error('D1 connection lost'))
				})
			})
		} as unknown as D1Database;
		const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		const e1 = await authenticateRedirect(brokenDb, 'abc123', 'secret', event('1.1.1.1')).catch((x) => x);
		const e2 = await authenticateProfile(brokenDb, 'alice', 'secret', event('1.1.1.1')).catch((x) => x);
		expect(isHttpError(e1, 503)).toBe(true);
		expect(isHttpError(e2, 503)).toBe(true);
		const logged = errSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');
		expect(logged).not.toContain('abc123');
		expect(logged).not.toContain('alice');
		expect(logged).not.toContain('secret');
		errSpy.mockRestore();
	});
});
