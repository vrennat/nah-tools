<svelte:head>
	<title>Privacy Policy | nah.tools</title>
	<meta name="description" content="How nah handles local file processing, existing redirects, browser storage and third-party requests." />
</svelte:head>

<article class="mx-auto max-w-3xl space-y-8">
	<header class="space-y-2">
		<h1 class="font-display text-3xl font-800 tracking-tight sm:text-4xl">Privacy Policy</h1>
		<p class="text-sm text-text-muted">Last updated: December 29, 2026</p>
	</header>
	<p class="text-lg text-text-muted">
		Browser tools process files on your device. Loading the site and downloading tools still
		require network requests.
	</p>
	<section class="space-y-3">
		<h2 class="text-xl font-bold">Local tools and browser storage</h2>
		<p class="text-text-muted">
			The browser tools for PDFs, images, media, transcription, developer utilities and text process
			their inputs on your device. Static QR content is encoded locally. Resume and invoice drafts,
			data-removal progress and preferences can be saved in browser storage; downloaded AI models
			can also be cached there. Export important drafts before clearing site data. Data-removal
			links and request emails take you to third parties and share the information you submit to them.
		</p>
	</section>
	<section class="space-y-3">
		<h2 class="text-xl font-bold">Existing short links and dynamic QR codes</h2>
		<p class="text-text-muted">
			go.nah.tools looks up the code or alias in the URL path. It checks Cloudflare KV first,
			then reads Cloudflare D1 on a cache miss. It reads the code, destination, active status,
			reason for disabling, expiry and UTM campaign fields. It adds saved UTM values to the
			destination URL before redirecting you.
		</p>
		<p class="text-text-muted">
			The worker caches those fields for direct code lookups in KV for one hour.
			It does not write to D1 or log clicks or scans.
		</p>
	</section>
	<section class="space-y-3">
		<h2 class="text-xl font-bold">MCP server</h2>
		<p class="text-text-muted">
			The MCP server processes requests and files sent by AI clients. It keeps request times
			by IP address in memory to limit requests per minute. When a PDF or PowerPoint tool
			fails, the error log includes the tool name and error type. It omits the message and file contents.
		</p>
	</section>
	<section class="space-y-3">
		<h2 class="text-xl font-bold">Network services and offline use</h2>
		<p class="text-text-muted">
			Cloudflare provides hosting, storage and redirects. The site loads Google Fonts.
			Media processing downloads FFmpeg from unpkg. Transcription downloads
			models through Hugging Face; background removal downloads models from a Cloudflare R2 host.
			These hosts receive the requests needed to deliver those resources; local processing does not
			mean there are no third-party connections.
		</p>
		<p class="text-text-muted">
			Some local tools may work after their code and required models have loaded, but offline use is
			not guaranteed. A first download, missing cache or cleared browser storage needs a connection.
		</p>
		<p class="text-text-muted">
			The application source does not include a Cloudflare Web Analytics beacon or application-set
			cookies. This does not establish that hosting logs, deployment-added analytics or provider
			cookies are absent. Their live configuration and retention are not documented in this repository.
			See <a href="https://www.cloudflare.com/privacypolicy/" class="text-accent underline">Cloudflare’s privacy policy</a>
			for its handling of infrastructure data.
		</p>
	</section>
	<section class="space-y-3">
		<h2 class="text-xl font-bold">Retention</h2>
		<p class="text-text-muted">
			Retiring the tools did not erase existing records. These can include link settings,
			passphrase hashes, bio pages and past analytics. Expiration does not delete a record.
			We do not specify a deletion schedule for this data or backups.
		</p>
	</section>
	<section class="space-y-3">
		<h2 class="text-xl font-bold">Source and contact</h2>
		<p class="text-text-muted">
			You can inspect the implementation and page history in
			<a href="https://github.com/vrennat/nah-tools" class="text-accent underline">the source repository</a>.
			Source code describes application behavior, not every live infrastructure setting.
			For questions, open a <a href="https://github.com/vrennat/nah-tools/issues" class="text-accent underline">GitHub issue</a>;
			do not post private data in a public issue.
		</p>
	</section>
</article>
