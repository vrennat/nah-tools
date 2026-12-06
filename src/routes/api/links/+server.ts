import { json, error } from '@sveltejs/kit';
import { readJson } from '$server/http';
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
	gateDestinationOrThrow,
	refuseFlaggedChangeForOwner,
	scheduleRecheck,
	servedUrl
} from '$server/link-gate/route';

export const POST: RequestHandler = async ({ request, platform }) => {
	const db = getDB(platform);

	const body = (await readJson(request)) as {
		url: string;
		passphrase?: string;
		alias?: string;
		label?: string;
		expires_at?: string;
		utm?: { source?: string; medium?: string; campaign?: string; term?: string; content?: string };
		turnstile_token?: string;
	};
	const { url, passphrase, alias, label, expires_at, utm, turnstile_token } = body;

	if (!url || typeof url !== 'string') {
		throw error(400, 'URL is required');
	}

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
	if (utm) {
		if (utm.source && utm.source.length > 200) throw error(400, 'utm_source must be 200 characters or fewer');
		if (utm.medium && utm.medium.length > 200) throw error(400, 'utm_medium must be 200 characters or fewer');
		if (utm.campaign && utm.campaign.length > 200) throw error(400, 'utm_campaign must be 200 characters or fewer');
		if (utm.term && utm.term.length > 200) throw error(400, 'utm_term must be 200 characters or fewer');
		if (utm.content && utm.content.length > 200) throw error(400, 'utm_content must be 200 characters or fewer');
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

	const body = (await readJson(request)) as {
		short_code: string;
		passphrase: string;
		url: string;
		utm?: { source?: string; medium?: string; campaign?: string; term?: string; content?: string };
	};
	const { short_code, passphrase, url } = body;

	if (!short_code || !passphrase || !url) {
		throw error(400, 'short_code, passphrase, and url are required');
	}
	// The owner of a flagged link learns why before anything is charged.
	await refuseFlaggedChangeForOwner(db, short_code, passphrase);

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

	const existing = await authenticateRedirect(db, short_code, passphrase, event);
	assertNotFlagged(existing);

	const gateUrl = servedUrl(normalizedUrl, body.utm);
	const decision = await gateDestinationOrThrow(platform, db, gateUrl, { budget });

	// Update destination URL
	await db
		.prepare(
			`UPDATE redirects SET destination_url = ?, utm_source = ?, utm_medium = ?, utm_campaign = ?, utm_term = ?, utm_content = ?, updated_at = datetime('now')
			 WHERE short_code = ? OR custom_alias = ?`
		)
		.bind(
			normalizedUrl,
			body.utm?.source ?? null,
			body.utm?.medium ?? null,
			body.utm?.campaign ?? null,
			body.utm?.term ?? null,
			body.utm?.content ?? null,
			short_code,
			short_code
		)
		.run();

	await invalidateRedirectCache(getKV(platform), db, short_code);
	scheduleRecheck(platform, db, decision, {
		shortCode: existing.short_code,
		storedUrl: normalizedUrl,
		storedUtm: body.utm,
		gateUrl,
		budget
	});
	return json({ success: true });
};

export const DELETE: RequestHandler = async (event) => {
	const { request, platform } = event;
	const db = getDB(platform);

	const body = (await readJson(request)) as { short_code: string; passphrase: string };
	const { short_code, passphrase } = body;

	if (!short_code || !passphrase) {
		throw error(400, 'short_code and passphrase are required');
	}

	await authenticateRedirect(db, short_code, passphrase, event);
	await deactivateRedirect(db, short_code);
	await invalidateRedirectCache(getKV(platform), db, short_code);
	return json({ success: true });
};
