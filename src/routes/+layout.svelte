<script lang="ts">
	import '../app.css';
	import Header from '$components/Header.svelte';
	import Footer from '$components/Footer.svelte';
	import CommandPalette from '$components/CommandPalette.svelte';
	import PlatformInstructions from '$components/PlatformInstructions.svelte';
	import { page } from '$app/state';

	let { children } = $props();
	let palette: CommandPalette;
</script>

<svelte:head>
	<link rel="canonical" href="https://nah.tools{page.url.pathname}" />
	{@html `<script type="application/ld+json">${JSON.stringify({
		"@context": "https://schema.org",
		"@type": "WebSite",
		"name": "nah",
		"url": "https://nah.tools",
		"description": "Free, open-source tools for PDFs, images, QR codes, and everyday tasks. Most tools process files in your browser; hosted links and pages use our servers.",
		"potentialAction": {
			"@type": "SearchAction",
			"target": "https://nah.tools/?q={search_term_string}",
			"query-input": "required name=search_term_string"
		}
	})}</script>`}
</svelte:head>

<a href="#main-content" class="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-[100] focus:rounded-lg focus:bg-accent focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-white focus:shadow-lg">
	Skip to content
</a>

<div class="flex min-h-screen flex-col">
	<Header onSearch={() => palette.open()} />
	<main id="main-content" class="mx-auto w-full max-w-6xl flex-1 px-4 pb-8 sm:px-6 lg:px-8">
		{@render children()}
		{#key page.url.pathname}
			<PlatformInstructions path={page.url.pathname} />
		{/key}
	</main>
	<Footer />
</div>

<!-- Site-wide command palette, activated by Cmd+K / Ctrl+K -->
<CommandPalette bind:this={palette} />
