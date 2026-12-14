<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';

	const {
		name = '',
		emails = '',
		returnTo,
		compact = false
	}: { name?: string; emails?: string; returnTo?: string; compact?: boolean } = $props();
</script>

<form
	method="POST"
	action="/third-parties"
	class={compact ? 'flex gap-2' : 'grid gap-4 sm:grid-cols-2'}
>
	{#if returnTo}<input type="hidden" name="return_to" value={returnTo} />{/if}
	<label class={compact ? 'flex-1' : 'field'}>
		<span class={compact ? 'sr-only' : 'field-label'}>{m.third_party_name()}</span><input
			name="name"
			value={name}
			required
			class="control w-full"
		/>
	</label>
	{#if compact}<input type="hidden" name="emails" value={emails} />{:else}
		<label class="field">
			<span class="field-label">{m.third_party_aliases()}</span><input
				name="aliases"
				class="control"
			/>
		</label>
		<label class="field sm:col-span-2">
			<span class="field-label">{m.third_party_emails()}</span><textarea
				name="emails"
				rows="2"
				value={emails}
				class="control"></textarea>
			<span class="text-xs text-stone-600">{m.third_party_emails_help()}</span>
		</label>
	{/if}
	<button class={compact ? 'btn-secondary' : 'btn sm:col-span-2 sm:w-fit'}>
		{m.common_create()}
	</button>
</form>
