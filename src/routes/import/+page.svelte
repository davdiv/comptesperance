<script lang="ts">
	import { enhance } from '$app/forms';
	import { m } from '#lib/paraglide/messages.js';
	import { getLocale } from '#lib/paraglide/runtime.js';
	import { CCP_DATE_FORMATS, type CcpDateFormat } from '#lib/types.ts';
	import PageHeader from '#lib/components/PageHeader.svelte';
	import Alert from '#lib/components/Alert.svelte';
	import type { PageProps } from './$types';

	const { data, form }: PageProps = $props();
	let retainedFile = $state(false);
	let chosenAccountId = $state<string | null>(null);
	const confirmation = $derived(form?.confirmation);
	const selectedAccountId = $derived(
		confirmation?.accountId ?? chosenAccountId ?? data.selectedAccountId
	);
	const selectedAccount = $derived(
		data.accounts.find((account) => account.id === selectedAccountId)
	);
	const showCcpDateFormat = $derived(
		selectedAccount
			? selectedAccount.format === 'ccp'
			: data.accounts.some((account) => account.format === 'ccp')
	);
	const locale = $derived(getLocale());
	function dateFormatLabel(format: CcpDateFormat): string {
		const upper = format.toUpperCase();
		return locale === 'fr' ? upper.replaceAll('D', 'J').replaceAll('Y', 'A') : upper;
	}
</script>

<div class="max-w-2xl space-y-6">
	<PageHeader title={m.import_title()} subtitle={m.import_subtitle()} />
	{#if form?.error}<Alert tone="error">{form.error}</Alert>{/if}
	{#if form?.ok}
		<Alert tone="success">
			{#if form.result.duplicate}
				{m.import_already_imported()}
			{:else}
				{m.import_success()}
				{form.result.format}: {form.result.transactions}
				{m.stat_transactions().toLowerCase()}.
			{/if}
		</Alert>
	{/if}
	<Alert>{m.import_duplicate_note()}</Alert>
	{#if data.accounts.length}
		<form
			method="POST"
			enctype="multipart/form-data"
			class="card space-y-4 p-4"
			use:enhance={() =>
				async ({ result, update }) => {
					retainedFile = result.type === 'success' && !!result.data?.confirmation;
					const reset = result.type === 'success' && !retainedFile;
					if (reset) chosenAccountId = null;
					await update({ reset });
				}}
		>
			<div class="space-y-4" hidden={retainedFile && !!confirmation}>
				<label class="field">
					<span class="field-label">{m.import_account()}</span>
					<select
						name="account_id"
						class="control"
						onchange={(event) => (chosenAccountId = event.currentTarget.value)}
					>
						<option value="" selected={!selectedAccountId}>{m.import_auto_account()}</option>
						{#each data.accounts as account (account.id)}<option
								value={account.id}
								selected={selectedAccountId === account.id}
							>
								{account.name} ({account.format === 'ccp' ? 'CCP' : 'SumUp'})
							</option>{/each}
					</select>
					<span class="text-xs text-stone-600">{m.import_auto_account_help()}</span>
				</label>
				{#if showCcpDateFormat}
					<label class="field">
						<span class="field-label">{m.import_ccp_date_format()}</span>
						<select name="ccp_date_format" class="control">
							<option value="">{m.import_auto_account()}</option>
							{#each CCP_DATE_FORMATS as format (format)}
								<option value={format}>{dateFormatLabel(format)}</option>
							{/each}
						</select>
						<span class="text-xs text-stone-600">{m.import_ccp_date_format_help()}</span>
					</label>
				{/if}
				<label class="field">
					<span class="field-label">{m.import_file()}</span>
					<input type="file" name="file" accept=".csv,text/csv" required class="file-input" />
				</label>
			</div>
			{#if confirmation}
				<input type="hidden" name="confirmation_key" value={confirmation.key} />
				<section class="space-y-3" aria-labelledby="import-confirmation-title">
					<h2 id="import-confirmation-title" class="text-lg font-semibold">
						{m.import_confirm_title()}
					</h2>
					<p class="text-sm text-stone-600">
						{m.import_confirm_description({ account: confirmation.accountName })}
					</p>
					<dl class="rounded-md bg-stone-50 p-3 text-sm">
						<dt class="font-medium">
							{confirmation.format === 'ccp' ? m.account_ccp_number() : m.account_sumup_emails()}
						</dt>
						{#each confirmation.identifiers as identifier (identifier)}
							<dd class="break-all">{identifier}</dd>
						{/each}
					</dl>
					<div class="flex flex-wrap items-center gap-2">
						<button name="confirm" value="save" class="btn">{m.import_confirm_save()}</button>
						<button name="confirm" value="import" class="btn-secondary">
							{m.import_confirm_only()}
						</button>
						<a href="/import" data-sveltekit-reload class="btn-secondary">{m.common_cancel()}</a>
					</div>
				</section>
			{:else}
				<button class="btn">{m.import_submit()}</button>
			{/if}
		</form>
	{:else}<Alert>{m.import_read_only_notice()}</Alert>{/if}
</div>
