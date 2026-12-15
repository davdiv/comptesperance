<script lang="ts">
	import type { Snippet } from 'svelte';
	import { documentDisplayName, documentDownloadHref } from '#lib/documents.ts';

	const {
		path,
		class: className = '',
		children
	}: {
		path: string;
		class?: string;
		children?: Snippet;
	} = $props();
</script>

<a
	class="link {className}"
	href={documentDownloadHref(path)}
	target="_blank"
	rel="noopener"
	title={path}
>
	{#if children}{@render children()}{:else}{documentDisplayName(path)}{/if}
</a>
