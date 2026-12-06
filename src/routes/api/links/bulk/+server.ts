import { json, error } from '@sveltejs/kit';
import { isNonEmptyString, optionalString, readJson } from '$server/http';
import type { RequestHandler } from './$types';
import { getDB, generateShortCode, createLink, isAliasAvailable } from '$server/db';
import { hashPassphrase } from '$server/auth';
import { validateUrlSafety, validateAlias, verifyTurnstile } from '$server/safety';
import { enforceCreationLimits } from '$server/creation-limits';
import { normalizeUrl } from '$utils/url';
import { assertModelBudget, gateDeps, judgeWithinBudget, logGateDecision } from '$server/link-gate/route';

/**
 * Each link runs the spam gate (up to 6 fetches, a blocklist lookup per hop
 * and model calls), so a bulk request is capped well below what one Worker
 * invocation can afford.
 */
const MAX_BULK_LINKS = 20;

const BULK_UNCHECKED_MESSAGE =
	'This destination could not be checked right now. Create this link on its own instead, so it can be checked again.';

export const POST: RequestHandler = async ({ request, platform }) => {
	const db = getDB(platform);

	const body = await readJson(request);
	const links = body.links;
	const passphrase = optionalString(body.passphrase, 'passphrase', true) ?? undefined;
	const turnstile_token = optionalString(body.turnstile_token, 'turnstile_token', true) ?? undefined;

	if (!links || !Array.isArray(links) || links.length === 0) {
		throw error(400, 'links array is required and must not be empty');
	}

	if (links.length > MAX_BULK_LINKS) {
		throw error(400, `Maximum ${MAX_BULK_LINKS} links per request`);
	}

	// Validate nested entry types upfront so malformed payloads fail with 400
	// before Turnstile, budgets, or DB writes run.
	const parsedLinks: Array<{ url: string; alias?: string; label?: string }> = [];
	for (const rawLink of links) {
		if (!rawLink || typeof rawLink !== 'object' || Array.isArray(rawLink)) {
			throw error(400, 'Each entry in links must be an object');
		}
		const link = rawLink as Record<string, unknown>;
		if (!isNonEmptyString(link.url)) {
			throw error(400, 'Each entry in links must have a non-empty string url');
		}
		const alias = optionalString(link.alias, 'alias', true) || undefined;
		const label = optionalString(link.label, 'label', true) || undefined;
		if (label && label.length > 200) {
			throw error(400, 'label must be 200 characters or fewer');
		}
		parsedLinks.push({ url: link.url, alias, label });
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

	// Each link in the batch counts against the daily cap.
	const budget = await assertModelBudget(platform, request, '');
	await enforceCreationLimits(platform, request, passphrase, links.length);

	// Hash passphrase if provided, otherwise anonymous
	let passphraseHash = '';
	if (passphrase && typeof passphrase === 'string') {
		if (passphrase.length < 8) {
			throw error(400, 'Passphrase must be at least 8 characters');
		}
		passphraseHash = await hashPassphrase(passphrase);
	}

	const results: Array<{ short_code: string; short_url: string; destination: string; error?: string }> = [];
	const deps = gateDeps(platform, db);

	for (const link of parsedLinks) {
		const destination = link.url;
		const linkAlias = link.alias;
		const linkLabel = link.label;
		try {
			const normalized = normalizeUrl(link.url);

			// Validate URL safety
			const safety = await validateUrlSafety(normalized, db);
			if (!safety.safe) {
				results.push({
					short_code: '', short_url: '', destination: link.url,
					error: safety.reason || 'URL is not allowed'
				});
				continue;
			}

			// Validate alias if provided
			if (linkAlias) {
				const aliasCheck = validateAlias(linkAlias);
				if (!aliasCheck.valid) {
					results.push({
						short_code: '', short_url: '', destination: link.url,
						error: aliasCheck.reason || 'Invalid alias'
					});
					continue;
				}
				const available = await isAliasAvailable(db, linkAlias);
				if (!available) {
					results.push({
						short_code: '', short_url: '', destination: link.url,
						error: 'Alias is already taken'
					});
					continue;
				}
			}

			// Every bulk link goes through the spam gate, one at a time.
			const decision = await judgeWithinBudget(platform, normalized, deps, budget);
			logGateDecision(decision);
			if (decision.verdict === 'block') {
				results.push({ short_code: '', short_url: '', destination: link.url, error: decision.message });
				continue;
			}
			// Bulk links are not rechecked in the background (twenty rechecks do not
			// fit in one waitUntil), so a link whose check could not finish is not
			// created here; created on its own, it gets the recheck.
			if (decision.log?.event === 'link_gate_allow_unchecked') {
				results.push({ short_code: '', short_url: '', destination: link.url, error: BULK_UNCHECKED_MESSAGE });
				continue;
			}

			const shortCode = generateShortCode();
			await createLink(db, shortCode, normalized, passphraseHash, {
				label: linkLabel,
				customAlias: linkAlias
			});

			const displayCode = linkAlias || shortCode;
			results.push({
				short_code: displayCode,
				short_url: `https://go.nah.tools/${displayCode}`,
				destination: link.url
			});
		} catch {
			results.push({
				short_code: '', short_url: '', destination,
				error: 'Failed to create link'
			});
		}
	}

	return json({ results }, { status: 201 });
};
