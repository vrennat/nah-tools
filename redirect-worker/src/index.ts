interface Env {
	DB: D1Database;
	KV: KVNamespace;
}

interface RedirectRow {
	destination_url: string;
	is_active: number;
	disabled_reason: string | null;
	short_code: string;
	expires_at: string | null;
	utm_source: string | null;
	utm_medium: string | null;
	utm_campaign: string | null;
	utm_term: string | null;
	utm_content: string | null;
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
		const cacheKey = `redirect:${code}`;
		let row: RedirectRow | null = null;

		const cached = await env.KV.get<RedirectRow>(cacheKey, 'json');
		if (cached && cached.short_code === code) {
			row = cached;
		} else {
			row = await env.DB.prepare(
				`SELECT short_code, destination_url, is_active, disabled_reason, expires_at,
				        utm_source, utm_medium, utm_campaign, utm_term, utm_content
				 FROM redirects
				 WHERE short_code = ? OR custom_alias = ?
				 ORDER BY CASE WHEN short_code = ? THEN 0 ELSE 1 END
				 LIMIT 1`
			)
				.bind(code, code, code)
				.first<RedirectRow>();

			// Cache canonical short_code rows in KV under their canonical key only
			if (row && row.short_code === code) {
				ctx.waitUntil(env.KV.put(cacheKey, JSON.stringify(row), { expirationTtl: KV_TTL }));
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

		return Response.redirect(destination, 302);
	}
};
