import { json, error } from '@sveltejs/kit';
import { isNonEmptyString, optionalString, readJson } from '$server/http';
import type { RequestHandler } from './$types';
import {
	getDB,
	getKV,
	authenticateRedirect,
	generateShortCode,
	createLink,
	isAliasAvailable,
	deactivateRedirect,
	invalidateRedirectCache
} from '$server/db';
import { hashPassphrase } from '$server/auth';
import { validateUrlSafety, validateAlias, verifyTurnstile } from '$server/safety';
import { enforceCreationLimits } from '$server/creation-limits';
import { normalizeUrl } from '$utils/url';
import {
	assertModelBudget,
	assertNotFlagged,
	FLAGGED_LINK_MESSAGE,
	gateDestinationOrThrow,
	scheduleRecheck,
	servedUrl
} from '$server/link-gate/route';

function parseUtm(raw: unknown): {
	source?: string;
	medium?: string;
	campaign?: string;
	term?: string;
	content?: string;
} | undefined {
	if (raw === undefined || raw === null) return undefined;
	if (typeof raw !== 'object' || Array.isArray(raw)) {
		throw error(400, 'utm must be an object');
	}
	const obj = raw as Record<string, unknown>;
	const source = optionalString(obj.source, 'utm.source', true) ?? undefined;
	const medium = optionalString(obj.medium, 'utm.medium', true) ?? undefined;
	const campaign = optionalString(obj.campaign, 'utm.campaign', true) ?? undefined;
	const term = optionalString(obj.term, 'utm.term', true) ?? undefined;
	const content = optionalString(obj.content, 'utm.content', true) ?? undefined;
	if (source && source.length > 200) throw error(400, 'utm_source must be 200 characters or fewer');
	if (medium && medium.length > 200) throw error(400, 'utm_medium must be 200 characters or fewer');
	if (campaign && campaign.length > 200) throw error(400, 'utm_campaign must be 200 characters or fewer');
	if (term && term.length > 200) throw error(400, 'utm_term must be 200 characters or fewer');
	if (content && content.length > 200) throw error(400, 'utm_content must be 200 characters or fewer');
	return { source, medium, campaign, term, content };
}

export const POST: RequestHandler = async ({ request, platform }) => {
	const db = getDB(platform);

	const body = await readJson(request);
	const url = body.url;
	if (!isNonEmptyString(url)) {
		throw error(400, 'URL is required');
	}
	const passphrase = optionalString(body.passphrase, 'passphrase', true) ?? undefined;
	const alias = optionalString(body.alias, 'alias', true) ?? undefined;
	const label = optionalString(body.label, 'label', true) ?? undefined;
	const expires_at = optionalString(body.expires_at, 'expires_at', true) ?? undefined;
	const turnstile_token = optionalString(body.turnstile_token, 'turnstile_token', true) ?? undefined;
	const utm = parseUtm(body.utm);

	const normalizedUrl = normalizeUrl(url);

	// Verify Turnstile if configured
	const turnstileSecret = platform?.env?.TURNSTILE_SECRET_KEY;
	if (turnstileSecret) {
		if (!turnstile_token) {
			throw error(400, 'Turnstile verification is required');
		}
		const ip = request.headers.get('cf-connecting-ip') || undefined;
		const valid = await verifyTurnstile(turnstile_token, turnstileSecret, ip);
		if (!valid) {
			throw error(403, 'Turnstile verification failed');
		}
	} else {
		console.warn('TURNSTILE_SECRET_KEY not configured - bot protection disabled');
	}

	// Validate URL safety
	const safety = await validateUrlSafety(normalizedUrl, db);
	if (!safety.safe) {
		throw error(400, safety.reason || 'URL is not allowed');
	}

	const budget = await assertModelBudget(platform, request, normalizedUrl);
	await enforceCreationLimits(platform, request, passphrase);

	// Validate alias if provided
	if (alias) {
		const aliasCheck = validateAlias(alias);
		if (!aliasCheck.valid) {
			throw error(400, aliasCheck.reason || 'Invalid alias');
		}
		const available = await isAliasAvailable(db, alias);
		if (!available) {
			throw error(409, 'This alias is already taken');
		}
	}

	// Validate expires_at: must parse to a valid date in the future
	if (expires_at !== undefined && expires_at !== null && expires_at !== '') {
		const expiry = new Date(expires_at);
		if (isNaN(expiry.getTime())) {
			throw error(400, 'expires_at must be a valid date');
		}
		if (expiry <= new Date()) {
			throw error(400, 'expires_at must be in the future');
		}
	}

	// Server-side length caps for optional fields
	if (label && label.length > 200) {
		throw error(400, 'label must be 200 characters or fewer');
	}

	// Hash passphrase if provided, otherwise anonymous
	let passphraseHash = '';
	if (passphrase && typeof passphrase === 'string') {
		if (passphrase.length < 8) {
			throw error(400, 'Passphrase must be at least 8 characters');
		}
		passphraseHash = await hashPassphrase(passphrase);
	}

	// Spam gate last: it fetches the destination and calls the model, so it
	// runs only for requests that passed every cheaper check. It judges the URL
	// the redirect worker will serve, UTM parameters included.
	const gateUrl = servedUrl(normalizedUrl, utm);
	const decision = await gateDestinationOrThrow(platform, db, gateUrl, { budget });

	const shortCode = generateShortCode();
	await createLink(db, shortCode, normalizedUrl, passphraseHash, {
		label,
		customAlias: alias,
		expiresAt: expires_at,
		utm
	});
	scheduleRecheck(platform, db, decision, { shortCode, storedUrl: normalizedUrl, storedUtm: utm, gateUrl, budget });

	const displayCode = alias || shortCode;

	const response: { short_code: string; short_url: string; manage_url?: string } = {
		short_code: displayCode,
		short_url: `https://go.nah.tools/${displayCode}`
	};

	if (passphraseHash) {
		response.manage_url = `/links/manage/${displayCode}`;
	}

	return json(response, { status: 201 });
};

export const PUT: RequestHandler = async (event) => {
	const { request, platform } = event;
	const db = getDB(platform);

	const body = await readJson(request);
	const { short_code, passphrase, url } = body;

	if (!isNonEmptyString(short_code) || !isNonEmptyString(passphrase) || !isNonEmptyString(url)) {
		throw error(400, 'short_code, passphrase, and url are required');
	}
	const utm = parseUtm(body.utm);

	// Authenticate and enforce passphrase throttling before charging any
	// destination budgets, and refuse flagged links with 409 before any charges.
	const existing = await authenticateRedirect(db, short_code, passphrase, event);
	assertNotFlagged(existing);

	const normalizedUrl = normalizeUrl(url);

	// Validate URL safety
	const safety = await validateUrlSafety(normalizedUrl, db);
	if (!safety.safe) {
		throw error(400, safety.reason || 'URL is not allowed');
	}

	// Destination changes share the creation budget, so one link cannot be
	// re-pointed at a stream of fresh domains.
	const budget = await assertModelBudget(platform, request, normalizedUrl);
	await enforceCreationLimits(platform, request, passphrase);

	const gateUrl = servedUrl(normalizedUrl, utm);
	const decision = await gateDestinationOrThrow(platform, db, gateUrl, { budget });

	// Update destination URL on the authenticated row's canonical short_code only
	// while it has not been concurrently flagged by a background recheck.
	const updateRes = await db
		.prepare(
			`UPDATE redirects SET destination_url = ?, utm_source = ?, utm_medium = ?, utm_campaign = ?, utm_term = ?, utm_content = ?, updated_at = datetime('now')
			 WHERE short_code = ? AND (disabled_reason IS NULL OR disabled_reason != 'destination_flagged')`
		)
		.bind(
			normalizedUrl,
			utm?.source ?? null,
			utm?.medium ?? null,
			utm?.campaign ?? null,
			utm?.term ?? null,
			utm?.content ?? null,
			existing.short_code
		)
		.run();

	if ((updateRes.meta?.changes ?? 0) === 0) {
		const latest = await db
			.prepare('SELECT disabled_reason FROM redirects WHERE short_code = ?')
			.bind(existing.short_code)
			.first<{ disabled_reason?: string | null }>();
		if (latest?.disabled_reason === 'destination_flagged') {
			throw error(409, FLAGGED_LINK_MESSAGE);
		}
		throw error(404, 'Dynamic code not found');
	}

	scheduleRecheck(platform, db, decision, {
		shortCode: existing.short_code,
		storedUrl: normalizedUrl,
		storedUtm: utm,
		gateUrl,
		budget
	});
	await invalidateRedirectCache(getKV(platform), db, existing.short_code);
	return json({ success: true });
};

export const DELETE: RequestHandler = async (event) => {
	const { request, platform } = event;
	const db = getDB(platform);

	const body = await readJson(request);
	const { short_code, passphrase } = body;

	if (!isNonEmptyString(short_code) || !isNonEmptyString(passphrase)) {
		throw error(400, 'short_code and passphrase are required');
	}

	const existing = await authenticateRedirect(db, short_code, passphrase, event);
	await deactivateRedirect(db, existing.short_code);
	await invalidateRedirectCache(getKV(platform), db, existing.short_code);
	return json({ success: true });
};
