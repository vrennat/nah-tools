import { browser } from '$app/environment';
import { goto } from '$app/navigation';
import { tick } from 'svelte';

export interface PendingFile {
	path: string;
	file: File;
	sourceLabel?: string;
}

// Browser-only, and scoped to one navigation. The URL and storage never contain
// the file or its name. Both the receiver and canceled navigation release it.
let pending: PendingFile | undefined;

export async function openToolWithFile(path: string, file: File, sourceLabel?: string) {
	if (!browser) return;
	const transfer = { path, file, sourceLabel };
	pending = transfer;
	try {
		await goto(path);
		await tick();
	} finally {
		if (pending === transfer) pending = undefined;
	}
}

export function consumePendingFile(path: string): PendingFile | undefined {
	if (!browser || pending?.path !== path) return;
	const transfer = pending;
	pending = undefined;
	return transfer;
}
