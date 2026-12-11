<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import type { CsvAccountSettings, CsvFormat } from '#lib/types.ts';

	const { settings }: { settings?: CsvAccountSettings } = $props();
	const initialFormat = () => settings?.csv_format ?? '';
	let format = $state<CsvFormat | ''>(initialFormat());
</script>

<fieldset class="grid gap-4 border-t border-stone-200 pt-3 sm:col-span-full sm:grid-cols-2">
	<legend class="pr-2 text-sm font-medium text-stone-700">{m.account_csv_settings()}</legend>
	<label class="field">
		<span class="field-label">{m.account_csv_format()}</span>
		<select name="csv_format" bind:value={format} required class="control">
			<option value="" disabled>{m.account_csv_format_required()}</option>
			<option value="ccp">CCP</option>
			<option value="sumup">SumUp</option>
		</select>
	</label>
	{#if format === 'ccp'}
		<label class="field">
			<span class="field-label">{m.account_ccp_number()}</span>
			<input name="ccp_account_number" value={settings?.ccp_account_number ?? ''} class="control" />
			<span class="text-xs text-stone-600">{m.account_ccp_number_help()}</span>
		</label>
	{:else if format === 'sumup'}
		<label class="field">
			<span class="field-label">{m.account_sumup_emails()}</span>
			<textarea name="sumup_emails" rows="2" class="control"
				>{settings?.sumup_emails?.join('\n') ?? ''}</textarea
			>
			<span class="text-xs text-stone-600">{m.account_sumup_emails_help()}</span>
		</label>
	{/if}
	<label class="field sm:col-span-2">
		<span class="field-label">{m.account_upload_groups()}</span>
		<textarea name="upload_groups" rows="2" class="control"
			>{settings?.upload_groups?.join('\n') ?? ''}</textarea
		>
		<span class="text-xs text-stone-600">{m.account_upload_groups_help()}</span>
	</label>
</fieldset>
