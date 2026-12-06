import { describe, it, expect } from 'vitest';
import { isHttpError } from '@sveltejs/kit';
import { isNonEmptyString, isPositiveInt, optionalString, readJson } from '$server/http';
import { migratedDb } from '$server/sqlite-d1';
import * as bioRoute from '../../routes/api/bio/+server';
import * as bioLookup from '../../routes/api/bio/lookup/+server';
import * as bioCheckHandle from '../../routes/api/bio/check-handle/+server';
import * as bioClick from '../../routes/api/bio/click/+server';
import * as bioLinks from '../../routes/api/bio/links/+server';
import * as bioReorder from '../../routes/api/bio/links/reorder/+server';
import * as linksRoute from '../../routes/api/links/+server';
import * as linksBulk from '../../routes/api/links/bulk/+server';
import * as linksLookup from '../../routes/api/links/lookup/+server';
import * as linksReport from '../../routes/api/links/report/+server';
import * as dynamicRoute from '../../routes/api/dynamic/+server';
import * as dynamicLookup from '../../routes/api/dynamic/lookup/+server';
import { hashPassphrase } from '$server/auth';
import { addBioLink, createProfile, MAX_BIO_LINKS } from '$server/bio-db';
import { cacheRedirectRow, invalidateRedirectCache } from '$server/db';

const req = (body: string, method = 'POST') => new Request('http://x/', { method, body });
const jsonReq = (body: unknown, method = 'POST') =>
	new Request('http://x/', { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('readJson', () => {
	it('parses valid JSON objects', async () => {
		expect(await readJson(req('{"a":1}'))).toEqual({ a: 1 });
	});

	it('throws 400 on malformed JSON', async () => {
		const e = await readJson(req('{nope')).catch((x) => x);
		expect(isHttpError(e, 400)).toBe(true);
	});

	it('throws 400 on empty body', async () => {
		const e = await readJson(req('')).catch((x) => x);
		expect(isHttpError(e, 400)).toBe(true);
	});

	it('throws 400 on null or array JSON bodies', async () => {
		expect(isHttpError(await readJson(req('null')).catch((x) => x), 400)).toBe(true);
		expect(isHttpError(await readJson(req('[1,2]')).catch((x) => x), 400)).toBe(true);
	});
});

describe('field validators', () => {
	it('isNonEmptyString accepts only non-empty strings', () => {
		expect(isNonEmptyString('abc')).toBe(true);
		expect(isNonEmptyString('')).toBe(false);
		expect(isNonEmptyString(123)).toBe(false);
		expect(isNonEmptyString({})).toBe(false);
		expect(isNonEmptyString(true)).toBe(false);
	});

	it('optionalString enforces string type and nullability', () => {
		expect(optionalString(undefined, 'f')).toBeUndefined();
		expect(optionalString('ok', 'f')).toBe('ok');
		expect(optionalString(null, 'f', true)).toBeNull();
		expect(() => optionalString(null, 'f', false)).toThrow();
		expect(() => optionalString(42, 'f', true)).toThrow();
		expect(() => optionalString({}, 'f')).toThrow();
	});

	it('isPositiveInt accepts positive safe integers only', () => {
		expect(isPositiveInt(1)).toBe(true);
		expect(isPositiveInt(0)).toBe(false);
		expect(isPositiveInt(-5)).toBe(false);
		expect(isPositiveInt(1.5)).toBe(false);
		expect(isPositiveInt('1')).toBe(false);
	});
});

describe('API routes return 400 (never 500) on invalid JSON field types', () => {
	const ev = (body: unknown, method = 'POST') => {
		const { db } = migratedDb();
		return {
			request: jsonReq(body, method),
			platform: { env: { DB: db, KV: {} } },
			locals: {}
		} as never;
	};

	const expect400 = async (p: unknown) => {
		const err = await Promise.resolve(p).catch((e) => e);
		expect(isHttpError(err, 400)).toBe(true);
	};

	it('rejects non-string handle/display_name/passphrase/bio/theme on /api/bio', async () => {
		await expect400(bioRoute.POST(ev({ handle: 123, display_name: 'A', passphrase: 'longpassword' })));
		await expect400(bioRoute.POST(ev({ handle: 'alice', display_name: 123, passphrase: 'longpassword' })));
		await expect400(bioRoute.POST(ev({ handle: 'alice', display_name: 'A', passphrase: 12345678 })));
		await expect400(bioRoute.POST(ev({ handle: 'alice', display_name: 'A', passphrase: 'longpassword', bio: { x: 1 } })));
		await expect400(bioRoute.PUT(ev({ handle: 123, passphrase: 'secret' }, 'PUT')));
		await expect400(bioRoute.PUT(ev({ handle: 'alice', passphrase: 'secret', display_name: 99 }, 'PUT')));
		await expect400(bioRoute.DELETE(ev({ handle: {}, passphrase: 'secret' }, 'DELETE')));
	});

	it('rejects non-string/invalid fields on /api/bio subroutes', async () => {
		await expect400(bioLookup.POST(ev({ handle: 123, passphrase: 'secret' })));
		await expect400(bioCheckHandle.POST(ev({ handle: 123 })));
		await expect400(bioClick.POST(ev({ handle: 123, link_id: 1 })));
		await expect400(bioClick.POST(ev({ handle: 'alice', link_id: '1' })));
		await expect400(bioLinks.POST(ev({ handle: 'alice', passphrase: 'pw', url: 123, title: 'x' })));
		await expect400(bioLinks.POST(ev({ handle: 'alice', passphrase: 'pw', url: 'https://example.com', title: 'x', order_index: null })));
		await expect400(bioLinks.PUT(ev({ handle: 'alice', passphrase: 'pw', link_id: '1' }, 'PUT')));
		await expect400(bioLinks.DELETE(ev({ handle: 'alice', passphrase: {}, link_id: 1 }, 'DELETE')));
		await expect400(bioReorder.POST(ev({ handle: 'alice', passphrase: 'pw', ordered_ids: ['bad'] })));
	});

	it('rejects non-string/invalid fields on /api/links and /api/dynamic routes', async () => {
		await expect400(linksLookup.POST(ev({ short_code: 123, passphrase: 'pw' })));
		await expect400(linksLookup.POST(ev({ short_code: 'abc', passphrase: {} })));
		await expect400(linksRoute.POST(ev({ url: 'https://example.com', alias: 123 })));
		await expect400(linksRoute.POST(ev({ url: 'https://example.com', utm: 'bad' })));
		await expect400(linksRoute.POST(ev({ url: 'https://example.com', passphrase: 12345678 })));
		await expect400(linksRoute.PUT(ev({ short_code: 123, passphrase: 'pw', url: 'https://example.com' }, 'PUT')));
		await expect400(linksRoute.DELETE(ev({ short_code: 'abc', passphrase: true }, 'DELETE')));
		await expect400(dynamicLookup.POST(ev({ short_code: 'abc', passphrase: 123 })));
		await expect400(dynamicRoute.POST(ev({ url: 'https://example.com', passphrase: 'longpassword', label: 123 })));
		await expect400(dynamicRoute.PUT(ev({ short_code: 'abc', passphrase: 'pw', url: 123 }, 'PUT')));
		await expect400(dynamicRoute.DELETE(ev({ short_code: 123, passphrase: 'pw' }, 'DELETE')));
	});

	it('rejects malformed nested entries with 400 on /api/bio and /api/links/bulk', async () => {
		await expect400(
			bioRoute.POST(
				ev({
					handle: 'alice',
					display_name: 'Alice',
					passphrase: 'longpassword',
					links: [{ url: 123, title: 'Bad' }]
				})
			)
		);
		await expect400(
			bioRoute.POST(
				ev({
					handle: 'alice',
					display_name: 'Alice',
					passphrase: 'longpassword',
					links: [null]
				})
			)
		);
		await expect400(
			bioRoute.POST(
				ev({
					handle: 'alice',
					display_name: 'Alice',
					passphrase: 'longpassword',
					links: null
				})
			)
		);
		await expect400(linksBulk.POST(ev({ links: [null] })));
		await expect400(linksBulk.POST(ev({ links: [{ url: 123 }] })));
		await expect400(linksBulk.POST(ev({ links: [{ url: 'https://example.com', alias: 99 }] })));
		await expect400(linksBulk.POST(ev({ links: [{ url: 'https://example.com', label: {} }] })));
	});

	it('validates /api/links/report payloads with 400 before charging the rate limiter', async () => {
		const { db } = migratedDb();
		const ip = '198.51.100.222';
		// Send more than the per-minute report rate limit of malformed payloads: every one must return 400, never 429
		for (let i = 0; i < 40; i++) {
			const err = await Promise.resolve(
				linksReport.POST({
					request: new Request('http://x/', {
						method: 'POST',
						headers: { 'cf-connecting-ip': ip },
						body: i % 2 === 0 ? '{bad' : JSON.stringify({ short_code: 123, reason: 'spam' })
					}),
					platform: { env: { DB: db, KV: {} } },
					locals: {}
				} as never)
			).catch((e) => e);
			expect(isHttpError(err, 400)).toBe(true);
		}
	});

	it('allows editing and deleting links on a profile at MAX_BIO_LINKS while rejecting adds and stale reorders', async () => {
		const { db, sqlite } = migratedDb();
		const passHash = await hashPassphrase('correct horse');
		await createProfile(db, 'fulluser', 'Full User', null, null, 'minimal', passHash);
		for (let i = 0; i < MAX_BIO_LINKS; i++) {
			await addBioLink(db, 'fulluser', `https://nah.tools/link-${i}`, `Link ${i}`, null, i);
		}
		const platform = { env: { DB: db, KV: {} } };

		// Adding a 201st link is rejected with 400
		const addErr = await Promise.resolve(
			bioLinks.POST({
				request: jsonReq({
					handle: 'fulluser',
					passphrase: 'correct horse',
					url: 'https://nah.tools/extra',
					title: 'Extra'
				}),
				platform,
				locals: {}
			} as never)
		).catch((e) => e);
		expect(isHttpError(addErr, 400)).toBe(true);

		const firstLink = sqlite
			.prepare("SELECT id, url FROM bio_links WHERE profile_handle = 'fulluser' ORDER BY order_index ASC LIMIT 1")
			.get() as { id: number; url: string };

		// PUT /api/bio/links rejects empty url or empty title when supplied
		await expect400(
			bioLinks.PUT({
				request: jsonReq({ handle: 'fulluser', passphrase: 'correct horse', link_id: firstLink.id, url: '' }, 'PUT'),
				platform,
				locals: {}
			} as never)
		);
		await expect400(
			bioLinks.PUT({
				request: jsonReq({ handle: 'fulluser', passphrase: 'correct horse', link_id: firstLink.id, title: '   ' }, 'PUT'),
				platform,
				locals: {}
			} as never)
		);

		// Editing a link at capacity succeeds
		const editRes = await bioLinks.PUT({
			request: jsonReq(
				{
					handle: 'fulluser',
					passphrase: 'correct horse',
					link_id: firstLink.id,
					url: firstLink.url,
					title: 'Renamed'
				},
				'PUT'
			),
			platform,
			locals: {}
		} as never);
		expect(editRes.status).toBe(200);

		// Stale reorder (missing one link ID) returns 409 with the authoritative link list
		const staleRes = await bioReorder.POST({
			request: jsonReq({
				handle: 'fulluser',
				passphrase: 'correct horse',
				ordered_ids: [firstLink.id]
			}),
			platform,
			locals: {}
		} as never);
		expect(staleRes.status).toBe(409);
		const staleBody = (await staleRes.json()) as { links: { id: number }[] };
		expect(staleBody.links).toHaveLength(MAX_BIO_LINKS);

		// Seed a matching click log AND a legacy mismatched-handle click log for firstLink
		sqlite
			.prepare(
				"INSERT INTO bio_profiles (handle, display_name, passphrase_hash) VALUES ('otheruser', 'Other', 'hash')"
			)
			.run();
		sqlite
			.prepare("INSERT INTO bio_click_logs (profile_handle, link_id, country) VALUES ('fulluser', ?, 'US')")
			.run(firstLink.id);
		sqlite
			.prepare("INSERT INTO bio_click_logs (profile_handle, link_id, country) VALUES ('otheruser', ?, 'US')")
			.run(firstLink.id);

		// Another user cannot delete fulluser's link or its click logs
		const { deleteBioLink } = await import('$server/bio-db');
		await deleteBioLink(db, 'otheruser', firstLink.id);
		expect(
			sqlite.prepare('SELECT COUNT(*) AS n FROM bio_links WHERE id = ?').get(firstLink.id)
		).toEqual({ n: 1 });
		expect(
			sqlite.prepare('SELECT COUNT(*) AS n FROM bio_click_logs WHERE link_id = ?').get(firstLink.id)
		).toEqual({ n: 2 });

		// Deleting a clicked link at capacity succeeds and removes all referencing click logs (including mismatched legacy rows)
		const delRes = await bioLinks.DELETE({
			request: jsonReq(
				{ handle: 'fulluser', passphrase: 'correct horse', link_id: firstLink.id },
				'DELETE'
			),
			platform,
			locals: {}
		} as never);
		expect(delRes.status).toBe(200);
		expect(
			sqlite.prepare('SELECT COUNT(*) AS n FROM bio_click_logs WHERE link_id = ?').get(firstLink.id)
		).toEqual({ n: 0 });

		// Logging a click against an already-deleted link atomically no-ops under foreign-key enforcement
		const { logBioClick } = await import('$server/bio-db');
		await expect(logBioClick(db, 'fulluser', firstLink.id, { country: 'US' })).resolves.toBeUndefined();
		expect(
			sqlite.prepare('SELECT COUNT(*) AS n FROM bio_click_logs WHERE link_id = ?').get(firstLink.id)
		).toEqual({ n: 0 });

		// Logging a click after the bio profile is deactivated atomically no-ops
		const secondLink = sqlite
			.prepare("SELECT id, click_count FROM bio_links WHERE profile_handle = 'fulluser' ORDER BY order_index ASC LIMIT 1")
			.get() as { id: number; click_count: number };
		sqlite.prepare("UPDATE bio_profiles SET is_active = 0 WHERE handle = 'fulluser'").run();
		await expect(logBioClick(db, 'fulluser', secondLink.id, { country: 'US' })).resolves.toBeUndefined();
		expect(
			sqlite.prepare('SELECT COUNT(*) AS n FROM bio_click_logs WHERE link_id = ?').get(secondLink.id)
		).toEqual({ n: 0 });
		expect(
			sqlite.prepare('SELECT click_count FROM bio_links WHERE id = ?').get(secondLink.id)
		).toEqual({ click_count: secondLink.click_count });
		sqlite.prepare("UPDATE bio_profiles SET is_active = 1 WHERE handle = 'fulluser'").run();

		// Reordering exact current IDs succeeds and persists the new order
		const remaining = (
			sqlite
				.prepare("SELECT id FROM bio_links WHERE profile_handle = 'fulluser' ORDER BY order_index ASC")
				.all() as { id: number }[]
		).map((r) => r.id);
		const reversed = [...remaining].reverse();
		const okReorder = await bioReorder.POST({
			request: jsonReq({
				handle: 'fulluser',
				passphrase: 'correct horse',
				ordered_ids: reversed
			}),
			platform,
			locals: {}
		} as never);
		expect(okReorder.status).toBe(200);
		const storedOrder = (
			sqlite
				.prepare("SELECT id FROM bio_links WHERE profile_handle = 'fulluser' ORDER BY order_index ASC")
				.all() as { id: number }[]
		).map((r) => r.id);
		expect(storedOrder).toEqual(reversed);

		// Legacy profiles with > MAX_BIO_LINKS links can still reorder their full link list
		sqlite
			.prepare(
				"INSERT INTO bio_links (profile_handle, url, title, order_index) VALUES ('fulluser', 'https://nah.tools/extra1', 'Extra 1', 200), ('fulluser', 'https://nah.tools/extra2', 'Extra 2', 201)"
			)
			.run();
		const legacyIds = (
			sqlite
				.prepare("SELECT id FROM bio_links WHERE profile_handle = 'fulluser' ORDER BY order_index ASC")
				.all() as { id: number }[]
		).map((r) => r.id);
		expect(legacyIds).toHaveLength(MAX_BIO_LINKS + 1);
		const swappedLegacy = [legacyIds[1], legacyIds[0], ...legacyIds.slice(2)];
		const legacyReorder = await bioReorder.POST({
			request: jsonReq({
				handle: 'fulluser',
				passphrase: 'correct horse',
				ordered_ids: swappedLegacy
			}),
			platform,
			locals: {}
		} as never);
		expect(legacyReorder.status).toBe(200);
		const storedLegacyOrder = (
			sqlite
				.prepare("SELECT id FROM bio_links WHERE profile_handle = 'fulluser' ORDER BY order_index ASC")
				.all() as { id: number }[]
		).map((r) => r.id);
		expect(storedLegacyOrder).toEqual(swappedLegacy);
	});

	it('scopes redirect DELETE to the authenticated row’s canonical short_code even on alias/code namespace collision', async () => {
		const { db, sqlite } = migratedDb();
		const hashA = await hashPassphrase('passphrase-A');
		const hashB = await hashPassphrase('passphrase-B');
		// Row A has short_code='shared01'; Row B has short_code='other002' with custom_alias='shared01'
		sqlite
			.prepare(
				"INSERT INTO redirects (short_code, destination_url, passphrase_hash, source) VALUES ('shared01', 'https://a.example/', ?, 'link')"
			)
			.run(hashA);
		sqlite
			.prepare(
				"INSERT INTO redirects (short_code, custom_alias, destination_url, passphrase_hash, source) VALUES ('other002', 'shared01', 'https://b.example/', ?, 'link')"
			)
			.run(hashB);

		const kv = { delete: async () => {} };
		const res = await linksRoute.DELETE({
			request: jsonReq({ short_code: 'shared01', passphrase: 'passphrase-A' }, 'DELETE'),
			platform: { env: { DB: db, KV: kv } },
			locals: {}
		} as never);
		expect(res.status).toBe(200);

		const rowA = sqlite.prepare("SELECT is_active FROM redirects WHERE short_code = 'shared01'").get();
		const rowB = sqlite.prepare("SELECT is_active FROM redirects WHERE short_code = 'other002'").get();
		expect(rowA).toEqual({ is_active: 0 });
		expect(rowB).toEqual({ is_active: 1 });
	});

	it('does not delete or overwrite another row’s short_code cache key on alias collision', async () => {
		const { db, sqlite } = migratedDb();
		sqlite
			.prepare(
				"INSERT INTO redirects (short_code, destination_url, passphrase_hash, source) VALUES ('shared01', 'https://a.example/', 'hA', 'link')"
			)
			.run();
		sqlite
			.prepare(
				"INSERT INTO redirects (short_code, custom_alias, destination_url, passphrase_hash, source) VALUES ('other002', 'shared01', 'https://b.example/', 'hB', 'link')"
			)
			.run();

		const kvStore = new Map<string, string>([
			['redirect:shared01', JSON.stringify({ short_code: 'shared01', destination_url: 'https://a.example/' })],
			['redirect:other002', JSON.stringify({ short_code: 'other002', destination_url: 'https://b.example/' })]
		]);
		const kv = {
			delete: async (k: string) => void kvStore.delete(k),
			put: async (k: string, v: string) => void kvStore.set(k, v)
		} as unknown as KVNamespace;

		// Invalidation clears only other002's canonical key, never touching shared01's canonical key
		await invalidateRedirectCache(kv, db, 'other002');
		expect(kvStore.has('redirect:other002')).toBe(false);
		expect(JSON.parse(kvStore.get('redirect:shared01')!)).toMatchObject({ short_code: 'shared01' });

		// cacheRedirectRow writes only other002's canonical key without overwriting shared01's canonical key
		await cacheRedirectRow(kv, db, 'other002');
		expect(JSON.parse(kvStore.get('redirect:other002')!)).toMatchObject({ short_code: 'other002' });
		expect(JSON.parse(kvStore.get('redirect:shared01')!)).toMatchObject({ short_code: 'shared01' });
	});

	it('returns 409 on PUT /api/links and PUT /api/dynamic if the row is concurrently flagged mid-request', async () => {
		const { db, sqlite } = migratedDb();
		const passHash = await hashPassphrase('correct horse');
		for (const code of ['race0001', 'race0002']) {
			sqlite
				.prepare(
					'INSERT INTO redirects (short_code, destination_url, passphrase_hash, source) VALUES (?, ?, ?, ?)'
				)
				.run(code, 'https://old.example/', passHash, 'link');
		}
		const kvStore = new Map<string, string>();
		const kv = {
			get: async (k: string) => kvStore.get(k) ?? null,
			put: async (k: string, v: string) => void kvStore.set(k, v),
			delete: async (k: string) => void kvStore.delete(k)
		};
		const origFetch = globalThis.fetch;
		let activeCode = '';
		globalThis.fetch = (async () => {
			// Flag ONLY the current request's row while the spam-gate fetch is in flight
			sqlite
				.prepare("UPDATE redirects SET is_active = 0, disabled_reason = 'destination_flagged' WHERE short_code = ?")
				.run(activeCode);
			return new Response('<title>Clean</title><p>Hello world. '.repeat(20) + '</p>', {
				headers: { 'content-type': 'text/html' }
			});
		}) as typeof fetch;

		try {
			for (const [route, code] of [
				[linksRoute.PUT, 'race0001'],
				[dynamicRoute.PUT, 'race0002']
			] as const) {
				activeCode = code;
				const err = await Promise.resolve(
					route({
						request: jsonReq(
							{ short_code: code, passphrase: 'correct horse', url: 'https://new.example/' },
							'PUT'
						),
						platform: { env: { DB: db, KV: kv }, context: { waitUntil: () => {} } },
						locals: {}
					} as never)
				).catch((e) => e);
				expect(isHttpError(err, 409)).toBe(true);
				const row = sqlite.prepare('SELECT destination_url FROM redirects WHERE short_code = ?').get(code);
				expect(row).toEqual({ destination_url: 'https://old.example/' });
			}
		} finally {
			globalThis.fetch = origFetch;
		}
	});

	it('returns 409 on PUT /api/dynamic if stored UTM parameters change concurrently before write', async () => {
		const { db, sqlite } = migratedDb();
		const passHash = await hashPassphrase('correct horse');
		sqlite
			.prepare(
				"INSERT INTO redirects (short_code, destination_url, passphrase_hash, utm_content, source) VALUES ('utmrace1', 'https://old.example/', ?, 'a', 'link')"
			)
			.run(passHash);
		const kvStore = new Map<string, string>();
		const kv = {
			get: async (k: string) => kvStore.get(k) ?? null,
			put: async (k: string, v: string) => void kvStore.set(k, v),
			delete: async (k: string) => void kvStore.delete(k)
		};
		const origFetch = globalThis.fetch;
		globalThis.fetch = (async () => {
			// Simulate concurrent PUT /api/links changing utm_content while dynamic PUT runs the gate
			sqlite.prepare("UPDATE redirects SET utm_content = 'b' WHERE short_code = 'utmrace1'").run();
			return new Response('<title>Clean</title><p>Hello world. '.repeat(20) + '</p>', {
				headers: { 'content-type': 'text/html' }
			});
		}) as typeof fetch;

		try {
			const err = await Promise.resolve(
				dynamicRoute.PUT({
					request: jsonReq(
						{ short_code: 'utmrace1', passphrase: 'correct horse', url: 'https://new.example/' },
						'PUT'
					),
					platform: { env: { DB: db, KV: kv }, context: { waitUntil: () => {} } },
					locals: {}
				} as never)
			).catch((e) => e);
			expect(isHttpError(err, 409)).toBe(true);
			const row = sqlite
				.prepare("SELECT destination_url, utm_content FROM redirects WHERE short_code = 'utmrace1'")
				.get();
			expect(row).toEqual({ destination_url: 'https://old.example/', utm_content: 'b' });
		} finally {
			globalThis.fetch = origFetch;
		}
	});
});
