<svelte:head>
	<title>Terms of Service | nah.tools</title>
	<meta name="description" content="nah terms of service. Free, open-source, provided as-is." />
</svelte:head>

<article class="mx-auto max-w-3xl space-y-8">
	<header class="space-y-2">
		<h1 class="font-display text-3xl font-800 tracking-tight sm:text-4xl">Terms of Service</h1>
		<p class="text-sm text-text-muted">Last updated: December 29, 2026</p>
	</header>

	<p class="text-lg text-text-muted">
		nah provides free, open-source browser tools. Use them for any lawful purpose.
	</p>

	<section class="space-y-3">
		<h2 class="text-xl font-bold">Static QR Codes</h2>
		<p class="text-text-muted">
			Static QR codes encode data directly into the QR pattern. They don't depend on our servers
			and will work forever. They're yours — we make no claim of ownership or control over them.
		</p>
	</section>

	<section class="space-y-3">
		<h2 class="text-xl font-bold">Existing short links and dynamic QR codes</h2>
		<p class="text-text-muted">
			Active, unexpired links still redirect on a best-effort basis. Creation and management
			have ended. Link-in-bio pages are no longer available.
		</p>
		<p class="text-text-muted">
			The redirect service looks up the code or alias, destination, status, expiry and UTM
			fields in KV or D1. It caches redirect details for one hour. It does not change database
			records or log clicks. See our <a href="/privacy" class="text-accent underline">privacy policy</a>.
		</p>
		<p class="text-text-muted">
			We may disable links used for harmful purposes, including the following.
		</p>
		<ul class="list-disc space-y-1 pl-6 text-text-muted">
			<li>Phishing or credential harvesting</li>
			<li>Malware distribution</li>
			<li>Spam or unsolicited bulk communications</li>
			<li>Illegal content of any kind</li>
			<li>Deceptive redirects (e.g., a code labeled "restaurant menu" that leads to a phishing page)</li>
		</ul>
	</section>

	<section class="space-y-3">
		<h2 class="text-xl font-bold">No Warranty</h2>
		<p class="text-text-muted">
			nah is provided "as is" without warranty of any kind. The service may experience
			downtime, bugs, or other issues. We do not guarantee that QR codes will be scannable by all
			devices in all conditions. We are not liable for any damages arising from your use of the
			service.
		</p>
	</section>

	<section class="space-y-3">
		<h2 class="text-xl font-bold">Acceptable Use</h2>
		<p class="text-text-muted">
			You may use nah for any lawful purpose, including commercial use. Don't attempt to
			overload or attack our servers or circumvent rate limits.
		</p>
	</section>

	<section class="space-y-3">
		<h2 class="text-xl font-bold">Service Changes</h2>
		<p class="text-text-muted">
			We may modify or discontinue the service at any time. Since nah is
			<a href="https://github.com/vrennat/nah-tools" class="text-accent underline decoration-border underline-offset-4 hover:decoration-accent">open source</a>,
			you can always self-host your own instance.
		</p>
	</section>

	<section class="space-y-3">
		<h2 class="text-xl font-bold">Governing Law</h2>
		<p class="text-text-muted">
			These terms are governed by the laws of California, United States. Any disputes will be
			resolved in the courts of California.
		</p>
	</section>

	<section class="space-y-3">
		<h2 class="text-xl font-bold">Contact</h2>
		<p class="text-text-muted">
			Questions? Open an issue on
			<a href="https://github.com/vrennat/nah-tools/issues" class="text-accent underline decoration-border underline-offset-4 hover:decoration-accent">GitHub</a>.
		</p>
	</section>
</article>
