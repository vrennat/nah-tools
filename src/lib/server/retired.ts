const retiredPage = `<!doctype html>
<html lang="en">
	<head>
		<meta charset="utf-8" />
		<meta name="viewport" content="width=device-width, initial-scale=1" />
		<title>Link tools retired | nah.tools</title>
		<style>
			body { margin: 15vh auto; padding: 0 1.5rem; max-width: 32rem; font: 1.125rem/1.6 system-ui, sans-serif; background: #f9fafb; color: #0f172a }
			h1 { line-height: 1.15; letter-spacing: -.03em }
			a { color: #1d4ed8 }
			@media (prefers-color-scheme: dark) {
				body { background: #0f172a; color: #f1f5f9 }
				a { color: #93c5fd }
			}
		</style>
	</head>
	<body>
		<main>
			<a href="/">nah.tools</a>
			<h1>Link tools retired</h1>
			<p>We’ve retired the short link and link-in-bio tools. You can no longer create or edit dynamic QR codes.</p>
			<p>Existing short links and dynamic QR codes still work unless they’ve expired or been disabled.</p>
			<a href="/qr">Make a static QR code</a>
		</main>
	</body>
</html>`;

export function retiredResponse(path: string): Response | undefined {
	if (/^\/api\/(?:links|dynamic|bio)(?:\/|$)/.test(path)) {
		return Response.json({ error: 'This service has been retired.' }, { status: 410 });
	}
	if (/^\/(?:links|why\/links)\/?$/.test(path) || /^\/(?:bio|links\/manage|qr\/manage)(?:\/|$)/.test(path)) {
		return new Response(retiredPage, {
			status: 410,
			headers: { 'Content-Type': 'text/html; charset=utf-8' }
		});
	}
}
