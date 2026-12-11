<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import PageHeader from '#lib/components/PageHeader.svelte';
	import Alert from '#lib/components/Alert.svelte';
	import type { PageProps } from './$types';

	const { data, form }: PageProps = $props();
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
		<form method="POST" enctype="multipart/form-data" class="card space-y-4 p-4">
			<label class="field"
				><span class="field-label">{m.import_account()}</span>
				<select name="account_id" class="control">
					<option value="" selected>{m.import_auto_account()}</option>
					{#each data.accounts as account (account.id)}<option value={account.id}
							>{account.name}</option
						>{/each}
				</select>
				<span class="text-xs text-stone-600">{m.import_auto_account_help()}</span>
			</label>
			<label class="field"
				><span class="field-label">{m.import_file()}</span>
				<input type="file" name="file" accept=".csv,text/csv" required class="file-input" />
			</label>
			<label class="field"
				><span class="field-label">{m.import_format()}</span>
				<select name="format" class="control">
					<option value="">{m.import_auto_detect()}</option>
					<option value="ccp">CCP</option>
					<option value="sumup">SumUp</option>
				</select>
			</label>
			<button class="btn">{m.import_submit()}</button>
		</form>
	{:else}<Alert>{m.import_read_only_notice()}</Alert>{/if}
</div>
