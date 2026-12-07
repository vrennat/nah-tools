<script lang="ts">
	import { detectFile, fileForTool, fileKindLabels } from '$lib/universal-drop/detect';
	import { matchingTools } from '$lib/universal-drop/tools';
	import { detectSourceFormat } from '$convert/detect';
	import { openToolWithFile } from '$lib/file-transfer';

	let picker: HTMLInputElement;
	let trigger: HTMLButtonElement;
	let dragging = $state(false);
	let reading = $state(false);
	let opening = $state(false);
	let error = $state('');
	let selection = $state.raw<{
		original: File;
		file: File;
		detected: Awaited<ReturnType<typeof detectFile>>;
	} | null>(null);
	let readId = 0;

	const tools = $derived.by(() => {
		if (!selection) return [];
		const { detected, file } = selection;
		return matchingTools(detected.kind).filter(({ path }) => {
			if (path === '/convert') return detectSourceFormat(file.name) !== null;
			if (path === '/pdf/images-to-pdf') return /\.(?:jpe?g|png|hei[cf])$/i.test(file.name);
			return true;
		});
	});

	async function inspect(file: File) {
		const id = ++readId;
		reading = true;
		selection = null;
		error = '';
		try {
			const detected = await detectFile(file);
			if (id === readId) selection = { original: file, file: fileForTool(file, detected), detected };
		} catch {
			if (id === readId) error = 'Could not read this file. Try choosing it again.';
		} finally {
			if (id === readId) reading = false;
		}
	}

	function clear() {
		readId++;
		reading = false;
		selection = null;
		error = '';
	}

	async function open(path: string) {
		if (!selection || opening) return;
		opening = true;
		error = '';
		try {
			await openToolWithFile(path, path === '/dev/hash' ? selection.original : selection.file);
		} catch {
			error = 'Could not open this tool. Try again.';
		} finally {
			opening = false;
		}
	}
</script>

<section class="mb-5" aria-label="Universal Drop">
	<button
		bind:this={trigger}
		type="button"
		class="flex w-full items-center gap-3 rounded-xl border-2 border-dashed p-4 text-left transition-colors sm:gap-4 sm:p-5 {dragging
			? 'border-accent bg-accent/5'
			: 'border-border bg-surface-alt hover:border-accent/60'}"
		onclick={() => picker.click()}
		ondragover={(event) => {
			event.preventDefault();
			dragging = event.dataTransfer?.types.includes('Files') ?? false;
		}}
		ondragleave={(event) => {
			if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) dragging = false;
		}}
		ondrop={(event) => {
			event.preventDefault();
			dragging = false;
			const file = event.dataTransfer?.files[0];
			if (file && !opening) void inspect(file);
		}}
	>
		<span class="pointer-events-none grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-accent/10 text-accent">
			<svg class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24" aria-hidden="true">
				<path stroke-linecap="round" stroke-linejoin="round" d="M7 16a4 4 0 01-.88-7.903A5 5 0 1115.9 6L16 6a5 5 0 011 9.9M15 13l-3-3m0 0l-3 3m3-3v12" />
			</svg>
		</span>
		<span class="pointer-events-none min-w-0">
			<span class="block font-display text-base font-700 text-text sm:text-lg">Drop a file or choose one</span>
			<span class="mt-0.5 block text-sm text-text-muted">Find tools for your file. It stays on this device.</span>
		</span>
	</button>
	<input
		bind:this={picker}
		type="file"
		class="hidden"
		aria-label="Choose a file"
		onchange={(event) => {
			const input = event.currentTarget;
			const file = input.files?.[0];
			if (file && !opening) void inspect(file);
			input.value = '';
		}}
	/>

	<div role="status">
		{#if reading}
			<p class="mt-3 text-sm text-text-muted">Checking file type…</p>
		{:else if selection}
			<div class="mt-3 flex items-start justify-between gap-3">
				<p class="min-w-0 text-sm text-text-muted">
					<span class="font-medium text-text">{fileKindLabels[selection.detected.kind]}</span>
					<span class="ms-1 [overflow-wrap:anywhere]">{selection.original.name}</span>
				</p>
				<button
					type="button"
					class="shrink-0 rounded px-2 py-1 text-xs text-text-muted hover:text-accent"
					onclick={() => { clear(); trigger.focus(); }}
					disabled={opening}
				>Clear file</button>
			</div>
		{/if}
	</div>

	{#if error}
		<p role="alert" class="mt-3 text-sm text-error">{error}</p>
	{/if}

	{#snippet toolList(items: typeof tools)}
		<ul class="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
			{#each items as tool (tool.path)}
				<li>
					<a
						href={tool.path}
						data-sveltekit-preload-data="off"
						class="block h-full rounded-lg border border-border px-3 py-2 text-sm font-medium text-text hover:border-accent/50 hover:bg-surface-alt hover:text-accent"
						onclick={(event) => {
							if (!tool.handoff || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
							event.preventDefault();
							void open(tool.path);
						}}
					>
						{tool.name} <span aria-hidden="true">&rarr;</span>
						{#if !tool.handoff}
							<span class="block text-xs font-normal text-text-muted">Choose your file in the tool</span>
						{/if}
					</a>
				</li>
			{/each}
		</ul>
	{/snippet}

	{#if selection}
		{#if selection.detected.kind === 'csv'}
			<p class="mt-1 text-xs text-text-muted">These tools open CSV as plain text or compute a file checksum.</p>
		{:else if ['zip', 'font', 'unknown'].includes(selection.detected.kind)}
			<p class="mt-1 text-xs text-text-muted">Use the hash generator to compute a checksum for this file.</p>
		{/if}
		{@render toolList(tools.slice(0, 6))}
		{#if tools.length > 6}
			{#key selection}
				<details class="mt-2">
					<summary class="w-fit cursor-pointer rounded py-1 text-sm text-accent">More matching tools</summary>
					{@render toolList(tools.slice(6))}
				</details>
			{/key}
		{/if}
	{/if}
</section>
