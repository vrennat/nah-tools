import type { ToolEntry } from '$lib/registry/types';
import { allTools, searchableTools } from '$lib/registry/index';

// Scoring tiers — higher is better. A tool's final score is the max across all
// tiers that apply; we don't sum them so that a keyword hit never beats a name
// prefix hit regardless of how many keywords match.
const SCORE = {
	PATH_EXACT: 120,
	NAME_PREFIX: 100,
	NAME_WORD_BOUNDARY: 80,
	KEYWORD_EXACT: 60,
	KEYWORD_PREFIX: 50,
	TOKEN_MATCH: 40,
	NAME_SUBSTRING: 30,
	FUZZY: 20,
	DESCRIPTION_SUBSTRING: 10
} as const;

function tokenize(s: string): string[] {
	// Split on non-word characters to get word tokens for boundary matching.
	return s.toLowerCase().split(/\W+/).filter(Boolean);
}

function nearToken(token: string, word: string): boolean {
	if (token.length < 3 || Math.abs(token.length - word.length) > 2) return false;

	// A compact abbreviation, e.g. "cmprs" for "compress".
	let matched = 0;
	for (const char of word) {
		if (char === token[matched]) matched++;
	}
	if (matched === token.length) return true;
	if (token.length < 4 || Math.abs(token.length - word.length) > 1) return false;

	// One substitution, insertion, deletion, or adjacent transposition.
	let index = 0;
	while (token[index] === word[index] && index < Math.min(token.length, word.length)) index++;
	if (token.length < word.length) return token.slice(index) === word.slice(index + 1);
	if (token.length > word.length) return token.slice(index + 1) === word.slice(index);
	return token.slice(index + 1) === word.slice(index + 1) ||
		(token[index] === word[index + 1] && token[index + 1] === word[index] &&
			token.slice(index + 2) === word.slice(index + 2));
}

function scoreEntry(entry: ToolEntry, q: string, queryWords: string[]): number {
	const nameLower = entry.name.toLowerCase();
	const descLower = entry.description.toLowerCase();
	const keywords = (entry.keywords ?? []).map((k) => k.toLowerCase());

	if (entry.path === q || entry.path.slice(1) === q) return SCORE.PATH_EXACT;
	const nameWords = tokenize(entry.name);
	let best = 0;

	// Exact name prefix match (e.g. query "merge" matches "Merge PDFs")
	if (nameLower.startsWith(q)) best = Math.max(best, SCORE.NAME_PREFIX);

	// Word-boundary name match: any word in the name starts with the query
	if (nameWords.some((w) => w.startsWith(q))) {
		best = Math.max(best, SCORE.NAME_WORD_BOUNDARY);
	}

	// Keyword matching: exact keyword equals query, or keyword starts with query
	for (const kw of keywords) {
		if (kw === q) {
			best = Math.max(best, SCORE.KEYWORD_EXACT);
		} else if (kw.startsWith(q)) {
			best = Math.max(best, SCORE.KEYWORD_PREFIX);
		}
	}

	// Substring fallbacks for when the query appears anywhere in name or desc
	if (nameLower.includes(q)) best = Math.max(best, SCORE.NAME_SUBSTRING);
	if (descLower.includes(q)) best = Math.max(best, SCORE.DESCRIPTION_SUBSTRING);

	if (best >= SCORE.TOKEN_MATCH || !queryWords.length) return best;

	const words = [...nameWords, ...tokenize(entry.path)];
	const exact = (token: string) => words.some((word) => word.startsWith(token));
	if (queryWords.every(exact)) return Math.max(best, SCORE.TOKEN_MATCH);
	if (queryWords.every((token) => exact(token) || words.some((word) => nearToken(token, word)))) {
		return Math.max(best, SCORE.FUZZY);
	}
	return best;
}

/**
 * Search tools by name, keywords, and description.
 * Returns an empty array for blank/whitespace queries.
 * Exact paths and strong name or keyword matches outrank fuzzy name and path matches.
 * Ties broken by family then name (alphabetical) for stable ordering.
 */
export function searchTools(query: string, limit = 50): ToolEntry[] {
	const q = query.trim().toLowerCase();
	if (!q) return [];

	const queryWords = tokenize(q);
	const scored: Array<{ entry: ToolEntry; score: number }> = [];

	for (const entry of searchableTools) {
		const score = scoreEntry(entry, q, queryWords);
		if (score > 0) scored.push({ entry, score });
	}

	scored.sort((a, b) => {
		if (b.score !== a.score) return b.score - a.score;
		// Tiebreak: family then name, both ascending
		const familyDiff = a.entry.family.localeCompare(b.entry.family);
		if (familyDiff !== 0) return familyDiff;
		return a.entry.name.localeCompare(b.entry.name);
	});

	return scored.slice(0, limit).map((s) => s.entry);
}

/**
 * Returns tools marked popular: true, in registry definition order.
 * Used for quick-access chips below the search input.
 */
export function popularTools(): ToolEntry[] {
	return allTools.filter((t) => t.popular === true);
}
