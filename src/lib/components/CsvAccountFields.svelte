<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { CSV_FORMATS, type CsvAccountSettings, type CsvFormat } from '#lib/types.ts';
	import { CSV_FORMAT_LABELS } from '#lib/labels.ts';

	const { settings }: { settings?: CsvAccountSettings } = $props();
	const initialFormat = () => settings?.csv_format ?? '';
	let format = $state<CsvFormat | ''>(initialFormat());
</script>

{#snippet listField(
	name:
		| 'sumup_emails'
		| 'stripe_descriptors'
		| 'helloasso_slugs'
		| 'stripe_sync_groups'
		| 'upload_groups',
	label: string,
	help: string
)}
	<label class="field" class:sm:col-span-2={name === 'upload_groups'}>
		<span class="field-label">{label}</span>
		<textarea {name} rows="2" class="control">{settings?.[name]?.join('\n') ?? ''}</textarea>
		<span class="text-xs text-stone-600">{help}</span>
	</label>
{/snippet}

<fieldset class="grid gap-4 border-t border-stone-200 pt-3 sm:col-span-full sm:grid-cols-2">
	<legend class="pr-2 text-sm font-medium text-stone-700">{m.account_csv_settings()}</legend>
	<label class="field">
		<span class="field-label">{m.account_csv_format()}</span>
		<select name="csv_format" bind:value={format} required class="control">
			<option value="" disabled>{m.account_csv_format_required()}</option>
			{#each CSV_FORMATS as option (option)}
				<option value={option}>{CSV_FORMAT_LABELS[option]}</option>
			{/each}
		</select>
	</label>
	{#if format === 'ccp'}
		<label class="field">
			<span class="field-label">{m.account_ccp_number()}</span>
			<input name="ccp_account_number" value={settings?.ccp_account_number ?? ''} class="control" />
			<span class="text-xs text-stone-600">{m.account_ccp_number_help()}</span>
		</label>
	{:else if format === 'sumup'}
		{@render listField('sumup_emails', m.account_sumup_emails(), m.account_sumup_emails_help())}
	{:else if format === 'stripe'}
		{@render listField(
			'stripe_descriptors',
			m.account_stripe_descriptors(),
			m.account_stripe_descriptors_help()
		)}
		<label class="field">
			<span class="field-label">{m.account_stripe_key_name()}</span>
			<input name="stripe_key_name" value={settings?.stripe_key_name ?? ''} class="control" />
			<span class="text-xs text-stone-600">{m.account_stripe_key_name_help()}</span>
		</label>
		{@render listField(
			'stripe_sync_groups',
			m.account_stripe_sync_groups(),
			m.account_stripe_sync_groups_help()
		)}
	{:else if format === 'helloasso'}
		{@render listField(
			'helloasso_slugs',
			m.account_helloasso_slugs(),
			m.account_helloasso_slugs_help()
		)}
	{/if}
	{@render listField('upload_groups', m.account_upload_groups(), m.account_upload_groups_help())}
</fieldset>
