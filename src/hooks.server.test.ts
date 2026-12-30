import { describe, it, expect } from 'vitest';
import { handle } from './hooks.server';

function run(path: string, method: string) {
	const url = new URL(path, 'https://nah.tools');
	return handle({
		event: { url, request: new Request(url, { method }) },
		resolve: async () => new Response('ok')
	} as unknown as Parameters<typeof handle>[0]);
}

describe.each(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'])('%s', (method) => {
	it.each(['/links', '/links/manage/abc', '/bio', '/bio/name', '/bio/manage/name', '/qr/manage/abc', '/why/links/'])('retires %s', async (path) => {
		const res = await run(path, method);
		expect(res.status).toBe(410);
		expect(res.headers.get('Content-Type')).toContain('text/html');
		expect(await res.text()).toContain('Existing short links');
	});

	it.each(['/api/bio/links/reorder', '/api/links', '/api/dynamic/lookup'])('returns JSON for %s', async (path) => {
		const res = await run(path, method);
		expect(res.status).toBe(410);
		expect(await res.json()).toHaveProperty('error');
	});

	it.each(['/qr', '/mcp', '/biology', '/api/links-extra'])('passes through %s', async (path) => {
		expect(await (await run(path, method)).text()).toBe('ok');
	});
});
