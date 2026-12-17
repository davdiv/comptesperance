<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { allocationsKey } from '#lib/allocations.ts';
	import { formatMoney } from '#lib/format.ts';
	import type { Category, FieldSource, PaymentMode, ProjectAllocation } from '#lib/types.ts';
	import FieldSourceHint from './FieldSourceHint.svelte';
	import ReferenceFields from './ReferenceFields.svelte';
	import DocumentLink from './DocumentLink.svelte';
	import { documentDisplayName } from '#lib/documents.ts';
	import Icon from './Icon.svelte';

	type Field = 'third_party_id' | 'category_id' | 'payment_mode_id' | 'excluded' | 'allocations';
	interface EditedTransaction {
		source: string;
		date: string;
		amount_cents: number;
		label: string;
		description?: string | null;
		category_id?: string | null;
		payment_mode_id?: string | null;
		third_party_id?: string | null;
		notes?: string | null;
		excluded: boolean;
		allocations: ProjectAllocation[];
		evidence: string[];
		sources: Record<Field, FieldSource>;
	}
	const {
		transaction,
		action,
		submitLabel,
		categories,
		paymentModes,
		projects,
		thirdParties,
		documents,
		class: className = ''
	}: {
		transaction?: EditedTransaction;
		action: string;
		submitLabel: string;
		categories: Category[];
		paymentModes: PaymentMode[];
		projects: { id: string; name: string }[];
		thirdParties: { id: string; name: string }[];
		documents: { path: string }[];
		class?: string;
	} = $props();

	const isManual = $derived(!transaction || transaction.source === 'manual');
	const initialAmount = () => (transaction ? (transaction.amount_cents / 100).toFixed(2) : '');
	const initialRows = () =>
		(transaction?.allocations ?? []).map((item) => ({
			project_id: item.project_id,
			amount: (item.amount_cents / 100).toFixed(2),
			note: item.note ?? ''
		}));
	let amount = $state(initialAmount());
	let rows = $state(initialRows());
	const cents = (value: string) =>
		Math.round(Number(value.replace(/\s/g, '').replace(',', '.')) * 100);
	const remaining = $derived(
		cents(amount) - rows.reduce((sum, row) => sum + (cents(row.amount) || 0), 0)
	);
	const linkable = $derived(
		documents.filter((document) => !transaction?.evidence.includes(document.path))
	);
	const hint = (field: Field) =>
		transaction && !isManual
			? { source: transaction.sources[field], field, canWrite: true, resetFormId: 'reset-' + field }
			: null;
</script>

<form method="POST" {action} enctype="multipart/form-data" class="space-y-4 {className}">
	{#if isManual}
		<div class="grid gap-3 sm:grid-cols-2">
			<label class="field">
				<span class="field-label">{m.transaction_date()}</span>
				<input name="date" type="date" value={transaction?.date ?? ''} required class="control" />
			</label>
			<label class="field">
				<span class="field-label">{m.transaction_amount()}</span>
				<input
					name="amount"
					bind:value={amount}
					required
					inputmode="decimal"
					placeholder="-12.50"
					class="control"
				/>
			</label>
			<label class="field">
				<span class="field-label">{m.common_label()}</span>
				<input name="label" value={transaction?.label ?? ''} class="control" />
			</label>
			<label class="field">
				<span class="field-label">{m.common_description()}</span>
				<input name="description" value={transaction?.description ?? ''} class="control" />
			</label>
		</div>
	{/if}
	<div class="grid gap-3 sm:grid-cols-2">
		<ReferenceFields
			{categories}
			{paymentModes}
			categoryId={transaction?.category_id ?? ''}
			paymentModeId={transaction?.payment_mode_id ?? ''}
		>
			{#snippet categoryHint()}{@const props = hint('category_id')}{#if props}<FieldSourceHint
						{...props}
					/>{/if}{/snippet}
			{#snippet paymentModeHint()}{@const props =
					hint('payment_mode_id')}{#if props}<FieldSourceHint {...props} />{/if}{/snippet}
		</ReferenceFields>
		<div class="space-y-1">
			<label class="field">
				<span class="field-label">{m.common_third_party()}</span>
				<select name="third_party_id" class="control">
					<option value="">—</option>
					{#each thirdParties as party (party.id)}<option
							value={party.id}
							selected={transaction?.third_party_id === party.id}
						>
							{party.name}
						</option>{/each}
				</select>
			</label>
			{#if hint('third_party_id')}<FieldSourceHint {...hint('third_party_id')!} />{/if}
		</div>
	</div>
	<label class="field">
		<span class="field-label">{m.common_notes()}</span>
		<textarea name="notes" class="control w-full" rows="3">{transaction?.notes ?? ''}</textarea>
	</label>
	<div class="space-y-1">
		<label class="flex items-center gap-2 text-sm">
			<input name="excluded" type="checkbox" class="checkbox" checked={transaction?.excluded} />
			{m.transaction_excluded()}
		</label>
		{#if hint('excluded')}<FieldSourceHint {...hint('excluded')!} />{/if}
	</div>

	<fieldset class="space-y-3 border-t border-stone-100 pt-4" id="allocations">
		<input type="hidden" name="allocations_shown" value="1" />
		{#if transaction}<input
				type="hidden"
				name="allocations_original"
				value={allocationsKey(transaction.allocations)}
			/>{/if}
		<div class="flex flex-wrap items-center justify-between gap-2">
			<legend class="card-title">{m.project_allocations()}</legend>
			{#if hint('allocations')}<FieldSourceHint {...hint('allocations')!} />{/if}
		</div>
		{#each rows as row, index (index)}
			<div class="flex flex-wrap items-end gap-2" data-allocation-row>
				<label class="field min-w-40 flex-1">
					<span class="field-label">{m.projects_title()}</span>
					<select name="allocation_project_id" bind:value={row.project_id} class="control">
						<option value="">—</option>
						{#if row.project_id && !projects.some((project) => project.id === row.project_id)}
							<option value={row.project_id}>
								{m.allocation_deleted_project()} ({row.project_id})
							</option>
						{/if}
						{#each projects as project (project.id)}<option
								value={project.id}
								disabled={rows.some((other, j) => j !== index && other.project_id === project.id)}
							>
								{project.name}
							</option>{/each}
					</select>
				</label>
				<label class="field">
					<span class="field-label">{m.common_amount()}</span>
					<input
						name="allocation_amount"
						bind:value={row.amount}
						inputmode="decimal"
						class="control w-28"
					/>
				</label>
				<label class="field min-w-24 flex-1">
					<span class="field-label">{m.common_notes()}</span>
					<input name="allocation_note" bind:value={row.note} class="control" />
				</label>
				<button
					type="button"
					class="btn-icon text-red-700"
					aria-label={m.common_delete()}
					title={m.common_delete()}
					onclick={() => rows.splice(index, 1)}
				>
					<Icon name="trash" />
				</button>
			</div>
		{/each}
		<div class="flex flex-wrap items-center gap-3">
			<button
				type="button"
				class="btn-secondary"
				onclick={() =>
					rows.push({
						project_id: '',
						amount: Number.isFinite(remaining) && remaining ? (remaining / 100).toFixed(2) : '',
						note: ''
					})}
			>
				<Icon name="plus" />{m.project_add_allocation()}
			</button>
			{#if Number.isFinite(remaining) && remaining && rows.length}<span
					class="text-xs text-stone-500"
				>
					{m.allocation_remaining({ amount: formatMoney(remaining) })}
				</span>{/if}
		</div>
	</fieldset>

	<fieldset class="space-y-3 border-t border-stone-100 pt-4">
		<input type="hidden" name="evidence_shown" value="1" />
		<legend class="card-title">{m.common_evidence()}</legend>
		{#if transaction?.evidence.length}
			<ul class="space-y-2 text-sm">
				{#each transaction.evidence as item (item)}
					<li class="flex items-center gap-3 rounded bg-stone-50 px-3 py-2">
						<input type="hidden" name="evidence_listed" value={item} />
						<input
							type="checkbox"
							name="evidence"
							value={item}
							checked
							class="checkbox"
							aria-label={m.evidence_keep()}
							title={m.evidence_keep()}
						/>
						<DocumentLink path={item} class="min-w-0 flex-1 truncate" />
					</li>
				{/each}
			</ul>
			<p class="text-xs text-stone-500">{m.evidence_keep_help()}</p>
		{/if}
		<label class="field">
			<span class="field-label">{m.transaction_evidence_upload()}</span>
			<input
				type="file"
				name="file"
				multiple
				accept=".pdf,.png,.jpg,.jpeg,.webp"
				class="file-input"
			/>
		</label>
		{#if linkable.length}
			<label class="field">
				<span class="field-label">{m.evidence_existing()}</span>
				<select
					name="link_document"
					multiple
					size={Math.min(10, Math.max(linkable.length, 4))}
					class="control"
				>
					{#each linkable as document (document.path)}<option
							value={document.path}
							title={document.path}
						>
							{documentDisplayName(document.path)}
						</option>{/each}
				</select>
				<span class="text-xs text-stone-500">{m.evidence_link_help()}</span>
			</label>
		{/if}
	</fieldset>
	<button class="btn">{submitLabel}</button>
</form>
