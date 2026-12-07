<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { afterNavigate } from '$app/navigation';
	import { page } from '$app/state';
	import { popularTools, searchTools } from '$lib/search/index';
	import { historyKeys, readToolHistory, saveToolHistory, withRecentTool, type ToolHistory } from '$lib/search/history';
	import { getFamily, searchableTools } from '$lib/registry/index';
	import type { ToolEntry } from '$lib/registry/types';

	const byPath = new Map(searchableTools.map((tool) => [tool.path, tool]));
	const popular = popularTools().slice(0, 6);

	let dialog: HTMLDialogElement;
	let input: HTMLInputElement;
	let query = $state('');
	let history = $state.raw<ToolHistory>({ recent: [], favorites: [] });
	let ready = false;

	const results = $derived(searchTools(query, searchableTools.length));
	const savedTools = $derived(history.favorites.flatMap((path) => byPath.get(path) ?? []));
	const recentTools = $derived(history.recent.flatMap((path) => byPath.get(path) ?? []));
	const shownPopular = $derived(popular.filter(({ path }) =>
		!history.favorites.includes(path) && !history.recent.includes(path)
	));

	onMount(() => {
		history = readToolHistory();
		ready = true;
		remember(page.url.pathname);
	});

	afterNavigate(({ to }) => {
		if (ready && to) remember(to.url.pathname);
		if (dialog?.open) close();
	});

	function remember(path: string) {
		const updated = withRecentTool(history, path);
		if (updated === history) return;
		history = updated;
		saveToolHistory('recent', history.recent);
	}

	function toggleFavorite(path: string) {
		const removing = history.favorites.includes(path);
		const favorites = removing
			? history.favorites.filter((favorite) => favorite !== path)
			: [...history.favorites, path];
		const active = document.activeElement;
		history = { ...history, favorites };
		saveToolHistory('favorites', history.favorites);
		void tick().then(() => {
			if (dialog.open && !active?.isConnected) input.focus();
		});
	}

	export function open() {
		if (dialog.open) return;
		dialog.showModal();
		input.focus();
	}

	function close() {
		dialog.close();
		query = '';
	}

	function handleShortcut(event: KeyboardEvent) {
		if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey ||
			event.key.toLowerCase() !== 'k' || event.repeat || event.isComposing) return;
		event.preventDefault();
		if (dialog.open) close();
		else open();
	}

	function handleDialogKey(event: KeyboardEvent) {
		if (event.isComposing) return;
		if (event.key === 'Escape') {
			event.preventDefault();
			close();
			return;
		}

		const active = document.activeElement;
		if (event.key === 'Tab') {
			const controls = dialog.querySelectorAll<HTMLElement>('input, button, a[href]');
			const edge = event.shiftKey ? controls[0] : controls[controls.length - 1];
			if (active === edge) {
				event.preventDefault();
				const next = event.shiftKey ? controls[controls.length - 1] : controls[0];
				next?.focus();
			}
			return;
		}

		if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' &&
			!(event.key === 'Enter' && active === input)) return;

		const links = [...dialog.querySelectorAll<HTMLAnchorElement>('a[data-tool-result]')];
		if (!links.length) return;
		const index = links.findIndex((link) => link === active);
		if (index < 0 && active !== input) return;
		event.preventDefault();

		if (event.key === 'Enter') {
			links[0].click();
			return;
		}
		const next = event.key === 'ArrowDown'
			? links[index + 1]
			: links[index === -1 ? links.length - 1 : index - 1];
		(next ?? input).focus();
	}
</script>

<svelte:window
	onkeydown={handleShortcut}
	onstorage={(event) => {
		if (event.key === null || event.key === historyKeys.recent || event.key === historyKeys.favorites) {
			history = readToolHistory();
		}
	}}
/>

<dialog
	bind:this={dialog}
	aria-labelledby="command-palette-title"
	onkeydown={handleDialogKey}
	onpointerdown={(event) => { if (event.target === dialog) close(); }}
	oncancel={(event) => { event.preventDefault(); close(); }}
	class="command-palette mx-auto mt-[min(10dvh,5rem)] max-h-[85dvh] w-[calc(100%-2rem)] max-w-xl overflow-hidden rounded-2xl border border-border bg-surface p-0 text-text shadow-xl backdrop:bg-black/50 backdrop:backdrop-blur-sm"
>
	<div class="flex max-h-[85dvh] flex-col">
		<h2 id="command-palette-title" class="sr-only">Command palette</h2>
		<div class="flex items-center gap-2 border-b border-border px-4 py-3">
			<svg class="h-5 w-5 shrink-0 text-text-muted" fill="none" stroke="currentColor" stroke-width="1.5" viewBox="0 0 24 24" aria-hidden="true">
				<path stroke-linecap="round" stroke-linejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z" />
			</svg>
			<input
				bind:this={input}
				bind:value={query}
				type="search"
				aria-label="Search tools"
				placeholder="Search tools…"
				autocomplete="off"
				spellcheck={false}
				class="min-w-0 flex-1 rounded bg-transparent px-1 py-1 text-base placeholder:text-text-muted"
			/>
			<button
				type="button"
				onclick={close}
				class="shrink-0 rounded border border-border px-2 py-1 text-sm text-text-muted hover:text-text"
			>Close</button>
		</div>

		{#snippet toolList(tools: ToolEntry[], label: string)}
			<section aria-label={label} class="py-2">
				{#if label !== 'Search results'}
					<h3 class="px-4 pt-1 pb-2 font-mono text-xs text-text-muted">{label}</h3>
				{/if}
				<ul>
					{#each tools as tool (tool.path)}
						{@const favorite = history.favorites.includes(tool.path)}
						<li class="flex items-center gap-1 pr-2 hover:bg-surface-alt focus-within:bg-surface-alt">
							<a
								data-tool-result
								href={tool.path}
								onclick={(event) => {
									if (!(event.metaKey || event.ctrlKey || event.altKey || event.shiftKey)) close();
								}}
								class="min-w-0 flex-1 rounded px-4 py-2 focus-visible:outline-offset-[-2px]"
							>
								<span class="text-sm font-medium">{tool.name}</span>
								{#if query.trim()}
									<span class="ms-2 text-xs text-text-muted">{getFamily(tool.family)?.name}</span>
									<span class="block text-xs leading-relaxed text-text-muted">{tool.description}</span>
								{/if}
							</a>
							<button
								type="button"
								aria-label={`Favorite ${tool.name}`}
								aria-pressed={favorite}
								title={favorite ? 'Remove from favorites' : 'Add to favorites'}
								class="h-10 w-10 shrink-0 rounded-lg border border-transparent text-lg hover:border-border hover:text-accent {favorite ? 'text-accent' : 'text-text-muted'}"
								onclick={() => toggleFavorite(tool.path)}
							><span aria-hidden="true">{favorite ? '★' : '☆'}</span></button>
						</li>
					{/each}
				</ul>
			</section>
		{/snippet}

		<div class="min-h-0 overflow-y-auto overscroll-contain">
			{#if query.trim()}
				<p class={results.length ? 'sr-only' : 'px-4 py-6 text-center text-sm text-text-muted'} role="status">
					{results.length ? `${results.length} tools found.` : 'No matching tools.'}
				</p>
				{#if results.length}{@render toolList(results, 'Search results')}{/if}
			{:else}
				{#if savedTools.length}{@render toolList(savedTools, 'Favorites')}{/if}
				{#if recentTools.length}{@render toolList(recentTools, 'Recent')}{/if}
				{#if shownPopular.length}{@render toolList(shownPopular, 'Popular tools')}{/if}
			{/if}
		</div>

		<p class="hidden shrink-0 border-t border-border px-4 py-2 text-xs text-text-muted sm:block">
			<kbd>↑</kbd> <kbd>↓</kbd> navigate <span class="mx-2">&middot;</span>
			<kbd>Enter</kbd> open <span class="mx-2">&middot;</span>
			<kbd>Esc</kbd> close
		</p>
	</div>
</dialog>

<style>
	:global(body:has(.command-palette[open])) {
		overflow: hidden;
	}
</style>
