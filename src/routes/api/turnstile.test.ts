import { describe, it, expect, vi, afterEach } from 'vitest';
import { migratedDb } from '$server/sqlite-d1';
import * as links from './links/+server';
import * as bulk from './links/bulk/+server';
import * as dynamic from './dynamic/+server';
import * as bio from './bio/+server';

const url = 'https://ok.example/';
const creates = [
	['/api/links', links.POST, { url }],
	['/api/links/bulk', bulk.POST, { links: [{ url }] }],
	['/api/dynamic', dynamic.POST, { url, passphrase: 'correct horse' }],
	['/api/bio', bio.POST, { handle: 'alice', display_name: 'Alice', passphrase: 'correct horse' }]
] as const;

afterEach(() => vi.unstubAllGlobals());

describe.each(creates)('POST %s with Turnstile configured', (path, handler, body) => {
	const post = (extra: Record<string, unknown>) => {
		const { db, sqlite } = migratedDb();
		const result = Promise.resolve(
			handler({
				request: new Request(`https://nah.tools${path}`, {
					method: 'POST',
					body: JSON.stringify({ ...body, ...extra })
				}),
				platform: { env: { DB: db, TURNSTILE_SECRET_KEY: 'test-secret' } }
			} as never)
		);
		const rows = () =>
			sqlite
				.prepare(
					'SELECT (SELECT COUNT(*) FROM redirects) + (SELECT COUNT(*) FROM bio_profiles) AS n'
				)
				.get();
		return { result, rows };
	};

	it('rejects a request without a token and stores nothing', async () => {
		const { result, rows } = post({});
		await expect(result).rejects.toMatchObject({
			status: 400,
			body: { message: 'Turnstile verification is required' }
		});
		expect(rows()).toEqual({ n: 0 });
	});

	it('rejects a token Cloudflare does not accept and stores nothing', async () => {
		vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: false })));
		const { result, rows } = post({ turnstile_token: 'forged' });
		await expect(result).rejects.toMatchObject({ status: 403 });
		expect(rows()).toEqual({ n: 0 });
	});
});
