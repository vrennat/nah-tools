import { searchableTools } from '$lib/registry/index';

const validPaths = new Set(searchableTools.map(({ path }) => path));
const maxRecent = 8;

export interface ToolHistory {
	recent: string[];
	favorites: string[];
}

export const historyKeys = {
	recent: 'nah:tool-history:recent',
	favorites: 'nah:tool-history:favorites'
} satisfies Record<keyof ToolHistory, string>;

function readPaths(key: string, fallback: string[]): string[] {
	try {
		const raw = localStorage.getItem(key);
		if (raw) {
			const value: unknown = JSON.parse(raw);
			if (Array.isArray(value)) {
				return [...new Set(value.filter((path): path is string =>
					typeof path === 'string' && validPaths.has(path)
				))];
			}
		}
	} catch {
		// Storage can be unavailable, blocked, or contain an obsolete value.
	}
	return fallback;
}

export function readToolHistory(fallback: ToolHistory = { recent: [], favorites: [] }): ToolHistory {
	return {
		recent: readPaths(historyKeys.recent, fallback.recent).slice(0, maxRecent),
		favorites: readPaths(historyKeys.favorites, fallback.favorites)
	};
}

export function saveToolHistory(field: keyof ToolHistory, paths: string[]) {
	try {
		localStorage.setItem(historyKeys[field], JSON.stringify(paths));
	} catch {
		// Keep the in-memory session usable.
	}
}

export function withRecentTool(history: ToolHistory, path: string): ToolHistory {
	if (!validPaths.has(path) || history.recent[0] === path) return history;
	return {
		...history,
		recent: [path, ...history.recent.filter((recent) => recent !== path)].slice(0, maxRecent)
	};
}
