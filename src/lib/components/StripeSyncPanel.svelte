<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import Alert from './Alert.svelte';

	const {
		accountId,
		keyConfigured,
		keyName,
		result,
		confirmation
	}: {
		accountId: string;
		keyConfigured: boolean;
		keyName?: string;
		result?: { path: string | null; added: number; updated: number; unchanged: number };
		confirmation?: { key: string; accountName: string; identifiers: string[] };
	} = $props();
</script>

<section class="card mb-6 space-y-4 p-5" aria-labelledby="stripe-sync-title">
	<div class="flex flex-wrap items-center justify-between gap-3">
		<div class="space-y-1">
			<h2 id="stripe-sync-title" class="card-title">{m.stripe_sync_title()}</h2>
			<p class="text-sm text-stone-600">
				{keyConfigured ? m.stripe_key_configured() : m.stripe_key_not_configured()}
			</p>
			{#if keyName}
				<p class="text-sm">
					<span class="text-stone-600">{m.account_stripe_key_name()}</span>
					<span class="font-mono break-all">{keyName}</span>
				</p>
			{/if}
		</div>
		{#if keyConfigured && !confirmation}
			<form method="POST" action="?/stripe_sync">
				<button class="btn">{m.stripe_sync_button()}</button>
			</form>
		{/if}
	</div>
	{#if result}
		<Alert tone="success">
			{#if result.path === null}
				{m.stripe_sync_up_to_date({ unchanged: result.unchanged })}
			{:else}
				{m.import_success({
					added: result.added,
					updated: result.updated,
					unchanged: result.unchanged
				})}
			{/if}
		</Alert>
	{/if}
	{#if confirmation}
		<form method="POST" action="?/stripe_sync" class="space-y-3">
			<input type="hidden" name="confirmation_key" value={confirmation.key} />
			<p class="text-sm text-stone-600">
				{m.stripe_sync_confirm_description({ account: confirmation.accountName })}
			</p>
			<dl class="rounded-md bg-stone-50 p-3 text-sm">
				<dt class="font-medium">{m.stripe_sync_identifiers()}</dt>
				{#each confirmation.identifiers as identifier (identifier)}
					<dd class="break-all">{identifier}</dd>
				{/each}
			</dl>
			<div class="flex flex-wrap items-center gap-2">
				<button name="confirm" value="save" class="btn">{m.import_confirm_save()}</button>
				<button name="confirm" value="import" class="btn-secondary">
					{m.stripe_sync_confirm_only()}
				</button>
				<a href="/accounts/{encodeURIComponent(accountId)}" class="btn-secondary">
					{m.common_cancel()}
				</a>
			</div>
		</form>
	{/if}
</section>
