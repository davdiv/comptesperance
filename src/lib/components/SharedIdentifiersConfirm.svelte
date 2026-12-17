<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	const props: { shared: unknown } = $props();
	const shared = $derived(
		props.shared as { action: string; fields: Record<string, string> } | undefined
	);
</script>

{#if shared}<form method="POST" action={shared.action || undefined}>
		{#each Object.entries(shared.fields) as [name, value] (name)}<input
				type="hidden"
				{name}
				{value}
			/>{/each}
		<input type="hidden" name="allow_shared" value="1" />
		<button class="btn-secondary">{m.third_party_save_anyway()}</button>
	</form>{/if}
