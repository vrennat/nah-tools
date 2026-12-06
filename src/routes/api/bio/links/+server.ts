import { json, error } from '@sveltejs/kit';
import { isNonEmptyString, isPositiveInt, optionalString, readJson } from '$server/http';
import type { RequestHandler } from './$types';
import { getDB } from '$server/db';
import {
	authenticateProfile,
	addBioLink,
	countBioLinks,
	updateBioLink,
	deleteBioLink,
	MAX_BIO_LINKS
} from '$server/bio-db';
import { validateUrlSafety } from '$server/safety';
import { normalizeUrl } from '$utils/url';
import { enforceCreationLimits } from '$server/creation-limits';
import { assertModelBudget, gateDestinationOrThrow, isOwnSite } from '$server/link-gate/route';

export const POST: RequestHandler = async (event) => {
	const { request, platform } = event;
	const db = getDB(platform);

	const body = await readJson(request);
	const { handle, passphrase, url, title, order_index } = body;

	if (!isNonEmptyString(handle) || !isNonEmptyString(passphrase) || !isNonEmptyString(url) || !isNonEmptyString(title)) {
		throw error(400, 'handle, passphrase, url, and title are required');
	}
	const icon = optionalString(body.icon, 'icon', true);
	if (
		order_index !== undefined &&
		(typeof order_index !== 'number' || !Number.isSafeInteger(order_index) || order_index < 0)
	) {
		throw error(400, 'order_index must be a non-negative integer');
	}

	// Server-side length caps
	if (title.length > 200) {
		throw error(400, 'title must be 200 characters or fewer');
	}
	if (icon && icon.length > 500) {
		throw error(400, 'icon must be 500 characters or fewer');
	}

	await authenticateProfile(db, handle, passphrase, event);

	if ((await countBioLinks(db, handle)) >= MAX_BIO_LINKS) {
		throw error(400, `Profiles can have at most ${MAX_BIO_LINKS} links`);
	}

	const normalizedUrl = normalizeUrl(url);
	const safety = await validateUrlSafety(normalizedUrl, db, { forRedirect: false });
	if (!safety.safe) {
		throw error(400, safety.reason || 'URL is not allowed');
	}

	// Each new link costs a destination check, so it shares the link-creation budget.
	const budget = isOwnSite(normalizedUrl) ? {} : await assertModelBudget(platform, request, normalizedUrl);
	await enforceCreationLimits(platform, request, passphrase);
	await gateDestinationOrThrow(platform, db, normalizedUrl, { forRedirect: false, budget });

	const link = await addBioLink(db, handle, normalizedUrl, title, icon ?? null, order_index ?? 0);

	return json({ link }, { status: 201 });
};

export const PUT: RequestHandler = async (event) => {
	const { request, platform } = event;
	const db = getDB(platform);

	const body = await readJson(request);
	const { handle, passphrase, link_id } = body;

	if (!isNonEmptyString(handle) || !isNonEmptyString(passphrase) || !isPositiveInt(link_id)) {
		throw error(400, 'handle, passphrase, and link_id are required');
	}
	let url = optionalString(body.url, 'url', false);
	const title = optionalString(body.title, 'title', false);
	if (url !== undefined && url.trim() === '') {
		throw error(400, 'url cannot be empty');
	}
	if (title !== undefined && title.trim() === '') {
		throw error(400, 'title cannot be empty');
	}
	const icon = optionalString(body.icon, 'icon', true);
	const is_active = body.is_active;
	if (is_active !== undefined && is_active !== 0 && is_active !== 1) {
		throw error(400, 'is_active must be 0 or 1');
	}

	await authenticateProfile(db, handle, passphrase, event);

	// Server-side length caps
	if (title && title.length > 200) {
		throw error(400, 'title must be 200 characters or fewer');
	}
	if (icon && icon.length > 500) {
		throw error(400, 'icon must be 500 characters or fewer');
	}

	// Validate URL if changing. The management page sends the URL with every
	// edit, so an unchanged URL (a title-only edit) is not checked or charged again.
	if (url) {
		const normalizedUrl = normalizeUrl(url);
		const current = await db
			.prepare('SELECT url FROM bio_links WHERE id = ? AND profile_handle = ?')
			.bind(link_id, handle)
			.first<{ url: string }>();
		if (current?.url !== normalizedUrl) {
			const safety = await validateUrlSafety(normalizedUrl, db, { forRedirect: false });
			if (!safety.safe) {
				throw error(400, safety.reason || 'URL is not allowed');
			}
			const budget = isOwnSite(normalizedUrl) ? {} : await assertModelBudget(platform, request, normalizedUrl);
			await enforceCreationLimits(platform, request, passphrase);
			await gateDestinationOrThrow(platform, db, normalizedUrl, { forRedirect: false, budget });
		}
		url = normalizedUrl;
	}

	await updateBioLink(db, handle, link_id, {
		url,
		title,
		icon,
		is_active: is_active as number | undefined
	});

	return json({ success: true });
};

export const DELETE: RequestHandler = async (event) => {
	const { request, platform } = event;
	const db = getDB(platform);

	const body = await readJson(request);
	const { handle, passphrase, link_id } = body;

	if (!isNonEmptyString(handle) || !isNonEmptyString(passphrase) || !isPositiveInt(link_id)) {
		throw error(400, 'handle, passphrase, and link_id are required');
	}

	await authenticateProfile(db, handle, passphrase, event);
	await deleteBioLink(db, handle, link_id);

	return json({ success: true });
};
