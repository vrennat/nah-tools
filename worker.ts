import app from './.svelte-kit/cloudflare/_worker.js';
import { retiredResponse } from './src/lib/server/retired';

export default {
	fetch(request: Request, env: { ASSETS: Fetcher }, ctx: ExecutionContext) {
		// Even form posts to retired paths should get 410 before SvelteKit checks their origin.
		return retiredResponse(new URL(request.url).pathname) ?? app.fetch(request, env, ctx);
	}
};
