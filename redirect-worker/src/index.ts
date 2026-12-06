/**
 * nah — Dynamic QR Code Redirect Worker
 * Deployed to go.nah.tools
 *
 * Handles: go.nah.tools/{code} → KV/D1 lookup → 302 redirect
 * Uses KV cache for hot redirects, falls back to D1 on miss.
 * Click logging via Analytics Engine (free, no D1 writes on hot path).
 */

interface Env {
	DB: D1Database;
	KV: KVNamespace;
	CLICKS: AnalyticsEngineDataset;
}

interface RedirectRow {
	destination_url: string;
	is_active: number;
	/** Set when the service disabled the link (migration 0004); absent before it. */
	disabled_reason?: string | null;
	short_code: string;
	expires_at: string | null;
	updated_at?: string | null;
	passphrase_hash: string;
	utm_source: string | null;
	utm_medium: string | null;
	utm_campaign: string | null;
	utm_term: string | null;
	utm_content: string | null;
}

/**
 * The link spam gate's own requests (User-Agent set in
 * src/lib/server/link-gate/fetch-chain.ts). A bio link to a short link is
 * checked by fetching it; that fetch is not a visitor's click.
 */
export const LINK_CHECK_UA_MARKER = 'nah.tools link check';

function getDeviceType(ua: string): string {
	if (!ua) return 'unknown';
	if (/bot|crawler|spider|crawling/i.test(ua)) return 'bot';
	if (/mobile|android|iphone|ipod/i.test(ua)) return 'mobile';
	if (/tablet|ipad/i.test(ua)) return 'tablet';
	return 'desktop';
}

function appendUTM(url: string, utm: Record<string, string | null>): string {
	const parsed = new URL(url);
	for (const [key, value] of Object.entries(utm)) {
		if (value) parsed.searchParams.set(key, value);
	}
	return parsed.toString();
}

const KV_TTL = 3600; // 1 hour

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const url = new URL(request.url);
		const code = url.pathname.slice(1); // strip leading /

		// Root or invalid short codes → redirect to main site
		if (!code || code.length < 3) {
			return Response.redirect('https://nah.tools', 302);
		}

		// KV-first lookup for canonical short_code entries only (`redirect:<code>`).
		// Alias lookups always resolve short_code-first precedence in D1 so a cached
		// alias can never override a canonical short_code.
		// Deploy order (matches docs/handoff-2026-11-13.md):
		//   1. D1 migration 0007_passphrase_attempts.sql
		//   2. `bun run deploy:redirect` (redirect-worker FIRST — immediately stops reading/writing alias keys while remaining 100% compatible with origin/main's canonical `redirect:<code>` writes/deletes)
		//   3. `bun run deploy` (main app SECOND)
		const cacheKey = `redirect:${code}`;
		let row: RedirectRow | null = null;

		const cached = await env.KV.get<RedirectRow>(cacheKey, 'json');
		if (cached && cached.short_code === code) {
			row = cached;
		} else {
			row = await env.DB.prepare(
				// SELECT * so this worker keeps working before migration 0004 adds disabled_reason.
				// short_code always takes precedence over custom_alias on any namespace collision.
				`SELECT * FROM redirects
				 WHERE short_code = ? OR custom_alias = ?
				 ORDER BY CASE WHEN short_code = ? THEN 0 ELSE 1 END
				 LIMIT 1`
			)
				.bind(code, code, code)
				.first<RedirectRow>();

			// Cache canonical short_code rows in KV under their canonical key only
			if (row && row.short_code === code) {
				ctx.waitUntil(env.KV.put(`redirect:${row.short_code}`, JSON.stringify(row), { expirationTtl: KV_TTL }));
			}
		}

		// Security headers applied to all non-redirect responses
		const secureHeaders = {
			'Content-Type': 'text/plain',
			'X-Content-Type-Options': 'nosniff',
			'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
		};

		if (!row) {
			return new Response('QR code not found.', {
				status: 404,
				headers: secureHeaders
			});
		}

		if (!row.is_active && row.disabled_reason) {
			return new Response(
				'This link was disabled because its destination was flagged as harmful. If you think this is wrong, report it at https://github.com/vrennat/nah-tools/issues.',
				{ status: 410, headers: secureHeaders }
			);
		}

		if (!row.is_active) {
			return new Response('This QR code has been deactivated by its owner.', {
				status: 410,
				headers: secureHeaders
			});
		}

		// Check expiration
		if (row.expires_at && new Date(row.expires_at) < new Date()) {
			return new Response('This link has expired.', {
				status: 410,
				headers: secureHeaders
			});
		}

		// Build destination URL with UTM parameters if present
		let destination = row.destination_url;
		const utm = {
			utm_source: row.utm_source,
			utm_medium: row.utm_medium,
			utm_campaign: row.utm_campaign,
			utm_term: row.utm_term,
			utm_content: row.utm_content
		};
		if (Object.values(utm).some((v) => v !== null)) {
			destination = appendUTM(destination, utm);
		}

		// Log click via Analytics Engine (free, fire-and-forget)
		// Only for passphrase-protected links (someone will view stats)
		const userAgent = request.headers.get('user-agent') || '';
		if (row.passphrase_hash !== '' && !userAgent.includes(LINK_CHECK_UA_MARKER)) {
			const referer = request.headers.get('referer') || null;
			const cf = (request as any).cf;

			env.CLICKS.writeDataPoint({
				indexes: [row.short_code],
				blobs: [
					cf?.country || '',
					cf?.city || '',
					cf?.region || '',
					getDeviceType(userAgent),
					referer || '',
					userAgent.slice(0, 256)
				],
				doubles: [Date.now()]
			});
		}

		return Response.redirect(destination, 302);
	}
};
