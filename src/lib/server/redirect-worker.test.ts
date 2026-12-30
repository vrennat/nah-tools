import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import worker from '../../../redirect-worker/src/index';

function fixture() {
	const sqlite = new DatabaseSync(':memory:');
	for (const file of readdirSync('migrations').filter((f) => f.endsWith('.sql')).sort()) {
		sqlite.exec(readFileSync('migrations/' + file, 'utf8'));
	}
	sqlite.exec(`
		INSERT INTO redirects (short_code, custom_alias, destination_url, passphrase_hash, is_active, disabled_reason, expires_at, utm_source) VALUES
		('shared01', NULL, 'https://canonical.example/', '', 1, NULL, NULL, NULL),
		('other002', 'shared01', 'https://alias.example/', '', 1, NULL, NULL, NULL),
		('code0001', 'alias', 'https://ok.example/?a=1#here', 'unused', 1, NULL, NULL, 'print'),
		('expired', NULL, 'https://ok.example/', '', 1, NULL, '2020-01-01', NULL),
		('inactive', NULL, 'https://ok.example/', '', 0, NULL, NULL, NULL),
		('disabled', NULL, 'https://ok.example/', '', 0, 'destination_flagged', NULL, NULL);
		PRAGMA query_only = ON;
	`);
	const cache = new Map<string, string>();
	const env = {
		DB: {
			prepare: (sql: string) => ({
				bind: (...args: string[]) => ({ first: async () => sqlite.prepare(sql).get(...args) })
			})
		},
		KV: {
			get: async (key: string) => JSON.parse(cache.get(key) ?? 'null'),
			put: async (key: string, value: string) => void cache.set(key, value)
		}
	};
	const visit = (code: string) => worker.fetch(
		new Request('https://go.nah.tools/' + code),
		env as unknown as Parameters<typeof worker.fetch>[1],
		{ waitUntil() {}, passThroughOnException() {}, props: {} }
	);
	return { visit, cache, sqlite };
}

describe('redirect worker', () => {
	it('preserves the query and fragment, adds UTM fields and caches only canonical records', async () => {
		const { visit, cache } = fixture();
		for (const code of ['alias', 'code0001']) {
			const res = await visit(code);
			expect(res.status).toBe(302);
			expect(res.headers.get('location')).toBe('https://ok.example/?a=1&utm_source=print#here');
		}
		expect([...cache.keys()]).toEqual(['redirect:code0001']);
		expect(cache.get('redirect:code0001')).not.toContain('passphrase_hash');
	});

	it('prefers a canonical code over a colliding alias even with an old alias cache entry', async () => {
		const { visit, cache } = fixture();
		cache.set('redirect:shared01', JSON.stringify({ short_code: 'other002', is_active: 1 }));
		expect((await visit('shared01')).headers.get('location')).toBe('https://canonical.example/');
	});

	it('serves a disabled record from KV without D1', async () => {
		const { visit, sqlite } = fixture();
		await visit('disabled');
		sqlite.close();
		const res = await visit('disabled');
		expect(res.status).toBe(410);
		const text = await res.text();
		expect(text).toContain('destination was flagged as harmful');
		expect(text).toContain('github.com/vrennat/nah-tools/issues');
		expect(text).not.toContain('by its owner');
	});

	it.each([
		['expired', 410, 'expired'],
		['inactive', 410, 'deactivated by its owner'],
		['missing', 404, 'not found']
	] as const)('handles %s', async (code, status, message) => {
		const res = await fixture().visit(code);
		expect(res.status).toBe(status);
		expect(await res.text()).toContain(message);
	});
});
