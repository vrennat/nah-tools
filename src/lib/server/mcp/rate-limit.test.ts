import { expect, it, vi } from 'vitest';
import { checkRateLimit } from './rate-limit';

it('allows 30 MCP requests per IP in a rolling minute', () => {
	vi.useFakeTimers();
	try {
		for (let i = 0; i < 30; i++) expect(checkRateLimit('a')).toBe(true);
		expect(checkRateLimit('a')).toBe(false);
		expect(checkRateLimit('b')).toBe(true);
		vi.advanceTimersByTime(59_999);
		expect(checkRateLimit('a')).toBe(false);
		vi.advanceTimersByTime(1);
		expect(checkRateLimit('a')).toBe(true);
	} finally {
		vi.useRealTimers();
	}
});
