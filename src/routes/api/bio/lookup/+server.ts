import { json, error } from '@sveltejs/kit';
import { isNonEmptyString, readJson } from '$server/http';
import type { RequestHandler } from './$types';
import { getDB } from '$server/db';
import { authenticateProfile, getAllBioLinks, getBioClickStats } from '$server/bio-db';

export const POST: RequestHandler = async (event) => {
	const { request, platform } = event;
	const db = getDB(platform);

	const body = await readJson(request);
	const { handle, passphrase } = body;

	if (!isNonEmptyString(handle) || !isNonEmptyString(passphrase)) {
		throw error(400, 'handle and passphrase are required');
	}

	const profile = await authenticateProfile(db, handle, passphrase, event);
	const links = await getAllBioLinks(db, handle);
	const stats = await getBioClickStats(db, handle);

	return json({
		handle: profile.handle,
		display_name: profile.display_name,
		bio: profile.bio,
		avatar_url: profile.avatar_url,
		theme: profile.theme,
		is_active: profile.is_active,
		created_at: profile.created_at,
		updated_at: profile.updated_at,
		links,
		stats
	});
};
