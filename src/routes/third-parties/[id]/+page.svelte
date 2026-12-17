<script lang="ts">
	import TransactionFilters from '#lib/components/TransactionFilters.svelte';
	import Pagination from '#lib/components/Pagination.svelte';
	import Amount from '#lib/components/Amount.svelte';
	import StatCard from '#lib/components/StatCard.svelte';

	import { m } from '#lib/paraglide/messages.js';

	import Alert from '#lib/components/Alert.svelte';
	import SharedIdentifiersConfirm from '#lib/components/SharedIdentifiersConfirm.svelte';
	import TransactionTable from '#lib/components/TransactionTable.svelte';
	import PageHeader from '#lib/components/PageHeader.svelte';
	import FormPanel from '#lib/components/FormPanel.svelte';
	import type { PageProps } from './$types';

	const { data, form }: PageProps = $props();
	const accountNames = $derived(
		Object.fromEntries(data.accounts.map((account) => [account.account_id, account.name]))
	);
</script>

<div class="space-y-6">
	<PageHeader
		title={data.party.name}
		subtitle={m.third_parties_subtitle()}
		back={{ href: '/third-parties', label: m.third_parties_title() }}
	>
		{#snippet meta()}{#if data.party.automatic}<span class="badge badge-neutral">
					{m.third_party_automatic()}
				</span>{/if}{#each data.party.names as name, i (i)}<span class="badge badge-neutral">
					{name}
				</span>{/each}{#each data.party.emails ?? [] as email (email)}<span
					class="badge badge-neutral"
				>
					{email}
				</span>{/each}{/snippet}
	</PageHeader>
	{#if form?.error}<Alert tone="error">{form.error}</Alert>{/if}
	<SharedIdentifiersConfirm shared={form && 'shared' in form ? form.shared : undefined} />
	<p class="text-xs text-stone-500">{m.third_party_match_help()}</p>

	<p class="text-sm text-stone-500">{m.third_party_perspective()}</p>
	<TransactionFilters
		filters={data.filters}
		options={data.filterOptions}
		config={data.config}
		current={data.filterUrl}
		fixed={data.fixedFilters}
		canWrite={data.user.canWrite}
		thirdPartyPerspective
	/>
	<div class="grid gap-4 sm:grid-cols-4">
		<StatCard label={m.stat_transactions()} value={data.total} />
		<div class="card px-5 py-4">
			<div class="text-xs text-stone-500">{m.transactions_total()}</div>
			<div class="mt-2 text-2xl font-semibold"><Amount cents={data.total_cents} /></div>
		</div>
		<div class="card px-5 py-4">
			<div class="text-xs text-stone-500">{m.account_incoming()}</div>
			<div class="mt-2 text-2xl font-semibold"><Amount cents={data.incoming_cents} /></div>
		</div>
		<div class="card px-5 py-4">
			<div class="text-xs text-stone-500">{m.account_outgoing()}</div>
			<div class="mt-2 text-2xl font-semibold"><Amount cents={data.outgoing_cents} /></div>
		</div>
	</div>
	<section class="table-wrap">
		<h2 class="border-b border-stone-200 px-4 py-3 font-semibold">
			{m.third_party_transactions()}
		</h2>
		<TransactionTable
			transactions={data.transactions}
			{accountNames}
			filterUrl={data.filterUrl}
			fixedFilters={data.fixedFilters}
		/>
	</section>
	<Pagination
		filters={data.filters}
		current={data.filterUrl}
		total={data.total}
		hidden={data.hidden_transfer_count}
	/>
	{#if data.user.canWrite}<FormPanel label={m.third_party_edit()} open={!!form?.error}>
			{#if data.party.automatic}<p class="text-sm text-stone-500">
					{m.third_party_automatic_help()}
				</p>{/if}
			<form method="POST" action="?/update" class="grid gap-4 sm:grid-cols-2">
				<label class="field">
					<span class="field-label">{m.third_party_name()}</span><input
						name="name"
						value={data.party.name}
						required
						class="control md:col-span-2"
					/>
				</label>
				<label class="field sm:col-span-2">
					<span class="field-label">{m.third_party_names()}</span><textarea
						name="names"
						rows="2"
						value={data.party.names.join('\n')}
						class="control"></textarea>
					<span class="text-xs text-stone-600">{m.third_party_names_help()}</span>
				</label>
				<label class="field sm:col-span-2">
					<span class="field-label">{m.third_party_emails()}</span><textarea
						name="emails"
						rows="2"
						value={data.party.emails?.join('\n') ?? ''}
						class="control"></textarea>
					<span class="text-xs text-stone-600">{m.third_party_emails_help()}</span>
				</label>
				<button class="btn sm:col-span-2 sm:w-fit">{m.common_save()}</button>
			</form>
			{#if data.party.automatic && data.savedParties.length}<form
					method="POST"
					action="?/link"
					class="flex flex-wrap items-end gap-3"
				>
					<label class="field">
						<span class="field-label">{m.third_party_link()}</span><select
							name="party_id"
							required
							class="control"
						>
							{#each data.savedParties as party (party.id)}<option value={party.id}>
									{party.name}
								</option>{/each}
						</select>
					</label>
					<button class="btn-secondary">{m.third_party_link_submit()}</button>
				</form>{/if}
			{#if !data.party.automatic}<form
					method="POST"
					action="?/delete"
					onsubmit={(event) => {
						if (!confirm(m.common_confirm_delete())) event.preventDefault();
					}}
				>
					<button class="btn-danger">{m.common_delete()}</button>
				</form>{/if}
		</FormPanel>{/if}
</div>
