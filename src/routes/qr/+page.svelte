<script lang="ts">
	import type { QRType, QRStyleOptions } from '$qr/types';
	import TypeSelector from '$components/TypeSelector.svelte';
	import URLInput from '$components/inputs/URLInput.svelte';
	import TextInput from '$components/inputs/TextInput.svelte';
	import WiFiInput from '$components/inputs/WiFiInput.svelte';
	import VCardInput from '$components/inputs/VCardInput.svelte';
	import EmailInput from '$components/inputs/EmailInput.svelte';
	import PhoneInput from '$components/inputs/PhoneInput.svelte';
	import SMSInput from '$components/inputs/SMSInput.svelte';
	import QRPreview from '$components/QRPreview.svelte';
	import StyleControls from '$components/StyleControls.svelte';
	import DownloadBar from '$components/DownloadBar.svelte';
	import BatchGenerator from '$components/BatchGenerator.svelte';

	let qrType: QRType = $state('url');
	let encodedData = $state('');
	let qrInstance: any = $state(null);

	let styleOptions: QRStyleOptions = $state({
		foreground: '#000000',
		background: '#ffffff',
		dotStyle: 'square',
		cornerSquareStyle: 'square',
		cornerDotStyle: 'square',
		errorCorrection: 'M',
		logo: undefined,
		logoSize: 0.4
	});

	$effect(() => {
		qrType;
		encodedData = '';
	});
</script>

<svelte:head>
	<title>Free QR Code Generator | nah.tools</title>
	<meta name="description" content="Make static QR codes in your browser. Customize the style and download individual codes or a batch." />
	{@html `<script type="application/ld+json">${JSON.stringify({
		"@context": "https://schema.org",
		"@type": "SoftwareApplication",
		"name": "nah — Free QR Code Generator",
		"url": "https://nah.tools/qr",
		"description": "Generate static QR codes for URLs, text, WiFi, vCards, email, phone and SMS in your browser.",
		"applicationCategory": "UtilityApplication",
		"operatingSystem": "Any",
		"offers": {
			"@type": "Offer",
			"price": "0",
			"priceCurrency": "USD"
		},
		"creator": {
			"@type": "Organization",
			"name": "nah",
			"url": "https://nah.tools"
		}
	})}</script>`}
</svelte:head>

<div class="space-y-6 sm:space-y-8">
	<section class="text-center">
		<h1 class="font-display text-3xl font-800 tracking-tight sm:text-5xl md:text-6xl">
			Free QR Code Generator. <span class="text-accent">No expiration.</span>
		</h1>
		<p class="mx-auto mt-2 hidden max-w-2xl text-base sm:block sm:mt-4 sm:text-lg text-text-muted">
			Generated in your browser — your data never touches our servers.
		</p>
	</section>

	<section class="rounded-xl border border-border bg-surface p-4 shadow-sm sm:p-6">
		<TypeSelector bind:selected={qrType} />

		<div class="mt-4 grid gap-6 sm:mt-6 sm:gap-8 lg:grid-cols-2">
			<div class="space-y-4 sm:space-y-6">
				<div>
					{#if qrType === 'url'}
						<URLInput bind:value={encodedData} defaultUrl="https://example.com" />
					{:else if qrType === 'text'}
						<TextInput bind:value={encodedData} />
					{:else if qrType === 'wifi'}
						<WiFiInput bind:value={encodedData} />
					{:else if qrType === 'vcard'}
						<VCardInput bind:value={encodedData} />
					{:else if qrType === 'email'}
						<EmailInput bind:value={encodedData} />
					{:else if qrType === 'phone'}
						<PhoneInput bind:value={encodedData} />
					{:else if qrType === 'sms'}
						<SMSInput bind:value={encodedData} />
					{/if}
				</div>

				<details class="group">
					<summary class="cursor-pointer text-sm font-medium text-text-muted hover:text-text">
						Customize style
					</summary>
					<div class="mt-4">
						<StyleControls bind:options={styleOptions} />
					</div>
				</details>
			</div>

			<div class="space-y-4">
				<QRPreview
					data={encodedData}
					options={styleOptions}
					onQRReady={(qr) => (qrInstance = qr)}
				/>
				<DownloadBar data={encodedData} qr={qrInstance} options={styleOptions} />
			</div>
		</div>
	</section>

	<section class="rounded-xl border border-border bg-surface p-6 shadow-sm">
		<details>
			<summary class="cursor-pointer text-sm font-medium text-text-muted hover:text-text">
				Batch generation — upload a CSV to generate multiple QR codes as a ZIP
			</summary>
			<div class="mt-4">
				<BatchGenerator options={styleOptions} />
			</div>
		</details>
	</section>
</div>
