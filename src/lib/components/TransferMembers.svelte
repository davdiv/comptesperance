<script lang="ts">
	import type { TransactionView } from '#lib/server/queries.ts';
	import { m } from '#lib/paraglide/messages.js';
	import TransactionLink from './TransactionLink.svelte';
	let {
		members,
		accountNames,
		canRemove = false
	}: {
		members: (Pick<TransactionView, 'account_id' | 'id' | 'date' | 'label' | 'amount_cents'> &
			Partial<Pick<TransactionView, 'is_pending'>>)[];
		accountNames: Record<string, string>;
		canRemove?: boolean;
	} = $props();
</script>

<ul class="divide-y divide-stone-100">
	{#each members as member (member.account_id + '/' + member.id)}
		<li class="py-2">
			<TransactionLink
				transaction={member}
				accountName={accountNames[member.account_id] ?? member.account_id}
			>
				{#if canRemove}<form method="POST" action="?/unlink_transfer">
						<input type="hidden" name="member" value={member.account_id + ':' + member.id} /><button
							class="btn-ghost btn-sm"
						>
							{m.transfer_remove_member()}
						</button>
					</form>{/if}
			</TransactionLink>
		</li>
	{/each}
</ul>
