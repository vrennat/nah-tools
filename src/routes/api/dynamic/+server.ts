import { json, error } from '@sveltejs/kit';
import { readJson } from '$server/http';
import type { RequestHandler } from './$types';
import { getDB, getKV, authenticateRedirect, generateShortCode, createRedirect, updateRedirect, deactivateRedirect, invalidateRedirectCache } from '$server/db';
import { hashPassphrase } from '$server/auth';
import { validateUrlSafety, verifyTurnstile } from '$server/safety';
import { enforceCreationLimits } from '$server/creation-limits';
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

	const body = (await readJson(request)) as { url: string; passphrase: string; label?: string; turnstile_token?: string };
	const { url, passphrase, label, turnstile_token } = body;

	if (!url || typeof url !== 'string') {
		throw error(400, 'URL is required');
	}
	const safety = await validateUrlSafety(url, db);
	if (!safety.safe) {
		throw error(400, safety.reason || 'URL is not allowed');
	}
	if (!passphrase || typeof passphrase !== 'string') {
		throw error(400, 'Passphrase is required');
	}
	if (passphrase.length < 8) {
		throw error(400, 'Passphrase must be at least 8 characters');
	}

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

	const budget = await assertModelBudget(platform, request, url);
	await enforceCreationLimits(platform, request, passphrase);

	const decision = await gateDestinationOrThrow(platform, db, url, { budget });

	const shortCode = generateShortCode();
	const passphraseHash = await hashPassphrase(passphrase);
	await createRedirect(db, shortCode, url, passphraseHash, label);
	scheduleRecheck(platform, db, decision, { shortCode, storedUrl: url, gateUrl: url, budget });

	return json(
		{
			short_code: shortCode,
			redirect_url: `https://go.nah.tools/${shortCode}`,
			manage_url: `/qr/manage/${shortCode}`
		},
		{ status: 201 }
	);
};

export const PUT: RequestHandler = async (event) => {
	const { request, platform } = event;
	const db = getDB(platform);

	const body = (await readJson(request)) as { short_code: string; passphrase: string; url: string };
	const { short_code, passphrase, url } = body;

	if (!short_code || !passphrase || !url) {
		throw error(400, 'short_code, passphrase, and url are required');
	}
	// The owner of a flagged link learns why before anything is charged.
	await refuseFlaggedChangeForOwner(db, short_code, passphrase);
	const safety = await validateUrlSafety(url, db);
	if (!safety.safe) {
		throw error(400, safety.reason || 'URL is not allowed');
	}

	// Destination changes share the creation budget.
	const budget = await assertModelBudget(platform, request, url);
	await enforceCreationLimits(platform, request, passphrase);

	const existing = await authenticateRedirect(db, short_code, passphrase, event);
	assertNotFlagged(existing);
	// This endpoint also reaches short links, whose stored UTM parameters it
	// keeps; the redirect worker appends them, so the gate must judge them too.
	const storedUtm = {
		source: existing.utm_source ?? undefined,
		medium: existing.utm_medium ?? undefined,
		campaign: existing.utm_campaign ?? undefined,
		term: existing.utm_term ?? undefined,
		content: existing.utm_content ?? undefined
	};
	const gateUrl = servedUrl(url, storedUtm);
	const decision = await gateDestinationOrThrow(platform, db, gateUrl, { budget });
	await updateRedirect(db, short_code, url);
	scheduleRecheck(platform, db, decision, { shortCode: existing.short_code, storedUrl: url, storedUtm, gateUrl, budget });
	await invalidateRedirectCache(getKV(platform), db, short_code);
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
