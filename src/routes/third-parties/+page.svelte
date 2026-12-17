<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';

	import PageHeader from '#lib/components/PageHeader.svelte';
	import Alert from '#lib/components/Alert.svelte';
	import SharedIdentifiersConfirm from '#lib/components/SharedIdentifiersConfirm.svelte';
	import EmptyState from '#lib/components/EmptyState.svelte';
	import FormPanel from '#lib/components/FormPanel.svelte';
	import Amount from '#lib/components/Amount.svelte';
	import TransactionFilters from '#lib/components/TransactionFilters.svelte';
	import type { PageProps } from './$types';

	const { data, form }: PageProps = $props();

	const partyQuery = $derived.by(() => {
		const url = new URL(data.filterUrl, 'http://localhost');
		url.searchParams.delete('limit');
		url.searchParams.delete('offset');
		const query = url.searchParams.toString();
		return query ? `?${query}` : '';
	});
</script>

<div class="space-y-6">
	<PageHeader title={m.third_parties_title()} subtitle={m.third_parties_subtitle()} />
	<p class="text-sm text-stone-500">{m.third_party_perspective()}</p>
	<TransactionFilters
		filters={data.filters}
		options={data.filterOptions}
		config={data.config}
		current={data.filterUrl}
		canWrite={data.user.canWrite}
		thirdPartyPerspective={true}
	/>
	{#if data.user.canWrite}
		<FormPanel label={m.third_party_new()} open={!!form?.error}>
			<form method="POST" class="grid gap-4 sm:grid-cols-2">
				<label class="field">
					<span class="field-label">{m.third_party_name()}</span><input
						name="name"
						required
						class="control"
					/>
				</label>
				<label class="field sm:col-span-2">
					<span class="field-label">{m.third_party_names()}</span><textarea
						name="names"
						rows="2"
						class="control"></textarea>
					<span class="text-xs text-stone-600">{m.third_party_names_help()}</span>
				</label>
				<label class="field sm:col-span-2">
					<span class="field-label">{m.third_party_emails()}</span><textarea
						name="emails"
						rows="2"
						class="control"></textarea>
					<span class="text-xs text-stone-600">{m.third_party_emails_help()}</span>
				</label>
				<button class="btn sm:col-span-2 sm:w-fit">{m.third_party_new()}</button>
			</form>
		</FormPanel>
	{/if}
	{#if form?.error}<Alert tone="error">{form.error}</Alert>{/if}
	<SharedIdentifiersConfirm shared={form && 'shared' in form ? form.shared : undefined} />
	<div class="table-wrap">
		<table class="table">
			<thead>
				<tr>
					<th>{m.third_party_name()}</th>
					<th>{m.third_party_names()}</th>
					<th>{m.third_party_emails()}</th>
					<th class="num">{m.third_party_transactions()}</th>
					<th class="num">{m.transactions_total()}</th>
				</tr>
			</thead>
			<tbody class="divide-y divide-stone-100">
				{#each data.thirdParties as party (party.id)}
					<tr class="hover:bg-stone-50">
						<td>
							<a
								class="link font-medium"
								href="/third-parties/{encodeURIComponent(party.id)}{partyQuery}"
							>
								{party.name}
							</a>{#if party.automatic}<span class="badge badge-neutral ml-2">
									{m.third_party_automatic()}
								</span>{/if}
						</td>
						<td class="px-4 py-3 text-stone-600">
							<div class="flex flex-wrap gap-1">
								{#each party.names as name, i (i)}<span class="badge badge-neutral">
										{name}
									</span>{:else}—{/each}
							</div>
						</td>
						<td class="px-4 py-3 text-stone-600">
							<div class="flex flex-wrap gap-1">
								{#each party.emails as email (email)}<span class="badge badge-neutral">
										{email}
									</span>{:else}—{/each}
							</div>
						</td>
						<td class="num">{party.transaction_count}</td>
						<td class="num"><Amount cents={party.total_cents} signed={false} /></td>
					</tr>
				{:else}
					<tr><td colspan="5"><EmptyState message={m.empty_state()} /></td></tr>
				{/each}
			</tbody>
		</table>
	</div>
</div>
