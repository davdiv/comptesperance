<script lang="ts">
	import type { FieldSource } from '#lib/types.ts';
	import { m } from '#lib/paraglide/messages.js';
	const {
		source,
		field,
		label = '',
		canWrite = false,
		resetFormId
	}: {
		source: FieldSource;
		field: string;
		label?: string;
		canWrite?: boolean;
		resetFormId?: string;
	} = $props();
</script>

<div class="flex flex-wrap items-center gap-2 text-xs text-stone-500">
	{#if label}<span>{label}:</span>{/if}
	{#if source.source === 'rule'}
		<a class="underline" href={`/settings/rules#${source.rule_id}`}>
			{m.import_source_rule({ name: source.rule_name ?? '' })}
		</a>
	{:else if source.source === 'explicit'}{m.import_source_explicit()}
	{:else if source.source === 'email'}{m.import_source_email()}
	{:else if source.source === 'name'}{m.import_source_name()}
	{:else if source.source === 'ambiguous'}{m.import_source_ambiguous()}
	{:else if source.source === 'guess'}{m.import_source_guess()}
	{:else if source.source === 'transfer'}{m.import_source_transfer()}
	{:else}{m.import_source_none()}{/if}
	{#if canWrite && source.source === 'explicit'}
		{#if resetFormId}<button class="underline" type="submit" form={resetFormId}>
				{m.import_reset()}
			</button>
		{:else}<form method="POST" action="?/reset_automatic">
				<input type="hidden" name="field" value={field} />
				<button class="underline" type="submit">{m.import_reset()}</button>
			</form>{/if}
	{/if}
</div>
