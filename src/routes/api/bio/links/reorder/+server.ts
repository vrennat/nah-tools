import { json, error } from '@sveltejs/kit';
import { isNonEmptyString, isPositiveInt, readJson } from '$server/http';
import type { RequestHandler } from './$types';
import { getDB } from '$server/db';
import { authenticateProfile, getAllBioLinks, reorderBioLinks } from '$server/bio-db';

export const POST: RequestHandler = async (event) => {
	const { request, platform } = event;
	const db = getDB(platform);

	const body = await readJson(request);
	const { handle, passphrase, ordered_ids } = body;

	if (!isNonEmptyString(handle) || !isNonEmptyString(passphrase) || !Array.isArray(ordered_ids)) {
		throw error(400, 'handle, passphrase, and ordered_ids are required');
	}
	if (!ordered_ids.every(isPositiveInt)) {
		throw error(400, 'ordered_ids must be an array of positive integers');
	}
	if (new Set(ordered_ids).size !== ordered_ids.length) {
		throw error(400, 'ordered_ids must not contain duplicates');
	}

	await authenticateProfile(db, handle, passphrase, event);
	const updated = await reorderBioLinks(db, handle, ordered_ids);
	if (!updated) {
		const links = await getAllBioLinks(db, handle);
		return json(
			{ message: 'Links changed in another session. Your list has been refreshed.', links },
			{ status: 409 }
		);
	}

	return json({ success: true });
};
