<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { formatDate, formatMoney } from '#lib/format.ts';
	import { checkpointSourceLabel } from '#lib/labels.ts';
	import type { ReconciledCheckpoint } from '#lib/server/balances.ts';
	import EmptyState from './EmptyState.svelte';
	import Icon from './Icon.svelte';
	const {
		checkpoints,
		canWrite,
		selectedId,
		referenceId
	}: {
		checkpoints: ReconciledCheckpoint[];
		canWrite: boolean;
		selectedId?: string | null;
		referenceId?: string;
	} = $props();
	const primary = $derived(
		checkpoints.find((checkpoint) => checkpoint.is_anchor) ?? checkpoints[0]
	);
	const history = $derived(checkpoints.filter((checkpoint) => checkpoint !== primary));
</script>

{#snippet checkpointTable(rows: ReconciledCheckpoint[])}
	<div class="relative overflow-x-auto">
		<table class="table">
			<thead
				><tr
					><th>{m.common_date()}</th><th>{m.checkpoint_source()}</th><th class="num"
						>{m.checkpoint_balance()}</th
					><th class="num">{m.checkpoint_computed()}</th><th>{m.checkpoint_status()}</th
					>{#if canWrite}<th><span class="sr-only">{m.common_actions()}</span></th>{/if}</tr
				></thead
			>
			<tbody
				>{#each rows as checkpoint (checkpoint.id)}
					<tr class={checkpoint.ignored ? 'bg-stone-50 text-stone-400' : ''}>
						<td class="whitespace-nowrap tabular-nums">{formatDate(checkpoint.date)}</td>
						<td
							><span
								class="badge {checkpoint.source === 'statement' && !checkpoint.ignored
									? 'badge-blue'
									: 'badge-neutral'}">{checkpointSourceLabel(checkpoint.source)}</span
							>
							{#if checkpoint.statement_file}<div
									class="mt-1 max-w-48 truncate text-xs text-stone-500"
									title={checkpoint.statement_file}
								>
									{checkpoint.statement_file}
								</div>{/if}
							{#if checkpoint.note}<div class="mt-1 text-xs text-stone-500">
									{checkpoint.note}
								</div>{/if}
						</td>
						<td class="num font-medium">{formatMoney(checkpoint.balance_cents)}</td>
						<td class="num"
							>{checkpoint.ignored ? '—' : formatMoney(checkpoint.computed_balance_cents)}</td
						>
						<td>
							{#if checkpoint.ignored}<span class="badge badge-neutral"
									>{m.checkpoint_ignored()}</span
								>
							{:else if checkpoint.difference_cents === 0}<span class="badge badge-neutral"
									>{m.checkpoint_ok()}</span
								>
							{:else}<span class="badge badge-amber"
									>{m.checkpoint_mismatch()} · {checkpoint.difference_cents > 0
										? '+'
										: ''}{formatMoney(checkpoint.difference_cents)}</span
								>{/if}
							{#if checkpoint.is_anchor}<div class="mt-1 text-xs text-stone-500">
									{m.checkpoint_anchor()}
								</div>{/if}
						</td>
						{#if canWrite}<td
								><div class="flex flex-wrap items-center gap-2">
									{#if !checkpoint.ignored && checkpoint.id !== referenceId}
										<form method="POST" action="?/set_reference_checkpoint">
											<input type="hidden" name="checkpoint_id" value={checkpoint.id} />
											<button class="btn-secondary btn-sm">{m.checkpoint_use_as_reference()}</button
											>
										</form>
									{/if}
									{#if checkpoint.source === 'manual'}<form
											method="POST"
											action="?/delete_checkpoint"
											onsubmit={(event) => {
												if (!confirm(m.common_confirm_delete())) event.preventDefault();
											}}
										>
											<input type="hidden" name="checkpoint_id" value={checkpoint.id} />
											<button class="btn-icon text-red-700" aria-label={m.common_delete()}
												><Icon name="trash" /></button
											>
										</form>{:else}<form method="POST" action="?/set_checkpoint_ignored">
											<input type="hidden" name="checkpoint_id" value={checkpoint.id} />
											<input
												type="hidden"
												name="ignored"
												value={checkpoint.ignored ? 'false' : 'true'}
											/>
											<button class="btn-secondary btn-sm"
												>{checkpoint.ignored
													? m.checkpoint_restore()
													: m.checkpoint_ignore()}</button
											>
										</form>{/if}
								</div></td
							>{/if}
					</tr>
				{/each}</tbody
			>
		</table>
	</div>
{/snippet}

<section id="checkpoints" class="card mb-6">
	<div class="card-header"><h2 class="card-title">{m.checkpoints_title()}</h2></div>
	{#if primary}
		{@render checkpointTable([primary])}
		{#if history.length}
			<details
				class="border-t border-stone-100"
				open={history.some((item) => item.id === selectedId)}
			>
				<summary
					class="cursor-pointer px-5 py-3 text-sm font-medium text-stone-600 hover:bg-stone-50"
					>{primary === checkpoints[0]
						? m.checkpoint_history({ count: history.length })
						: m.checkpoint_other_history({ count: history.length })}</summary
				>
				{@render checkpointTable(history)}
			</details>
		{/if}
	{:else}<EmptyState message={m.checkpoint_empty()} />{/if}
	{#if canWrite}
		<details class="border-t border-stone-100">
			<summary class="cursor-pointer px-5 py-3 text-sm font-medium text-stone-600 hover:bg-stone-50"
				>{m.checkpoint_add()}</summary
			>
			<form
				method="POST"
				action="?/add_checkpoint"
				class="grid gap-4 border-t border-stone-100 p-5 sm:grid-cols-2 lg:grid-cols-4"
			>
				<label class="field"
					><span class="field-label">{m.common_date()}</span><input
						name="date"
						type="date"
						required
						class="control"
					/></label
				>
				<label class="field"
					><span class="field-label">{m.checkpoint_balance()}</span><input
						name="balance"
						inputmode="decimal"
						required
						class="control"
					/></label
				>
				<label class="field"
					><span class="field-label">{m.common_notes()}</span><input
						name="note"
						class="control"
					/></label
				>
				<button class="btn self-end">{m.checkpoint_add()}</button>
			</form>
		</details>
	{/if}
</section>
