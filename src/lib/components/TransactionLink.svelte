<script lang="ts">
	import type { Snippet } from 'svelte';
	import { formatDate } from '#lib/format.ts';
	import { transactionDetail, transactionLabel } from '#lib/labels.ts';
	import PendingTransactionBadge from '#lib/components/PendingTransactionBadge.svelte';
	import Amount from './Amount.svelte';
	let {
		transaction,
		accountName,
		children
	}: {
		transaction: {
			account_id: string;
			id: string;
			label: string;
			description?: string | null;
			date?: string;
			amount_cents?: number;
			is_pending?: boolean;
		};
		accountName?: string | null;
		children?: Snippet;
	} = $props();
	const detail = $derived(transactionDetail(transaction));
	const meta = $derived(
		[accountName, transaction.date && formatDate(transaction.date)].filter(Boolean).join(' · ')
	);
</script>

<div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
	<a
		class="row-link min-w-0 flex-1 basis-36 [overflow-wrap:anywhere]"
		href="/transactions/{transaction.account_id}/{transaction.id}"
	>
		{#if meta}<span class="block text-xs font-normal text-stone-500">
				{meta}
			</span>{/if}{transactionLabel(transaction)}{#if detail}<span
				class="mt-0.5 block text-xs font-normal text-stone-500"
				title={detail}
			>
				{detail}
			</span>{/if}
	</a>
	{#if transaction.is_pending}<PendingTransactionBadge />{/if}
	{#if transaction.amount_cents !== undefined}<Amount
			cents={transaction.amount_cents}
			class="shrink-0"
		/>{/if}
	{@render children?.()}
</div>
