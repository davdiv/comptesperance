<script lang="ts">
	import TransactionFilters from '#lib/components/TransactionFilters.svelte';
	import Icon from '#lib/components/Icon.svelte';
	import Pagination from '#lib/components/Pagination.svelte';
	import TransactionTable from '#lib/components/TransactionTable.svelte';

	import { m } from '#lib/paraglide/messages.js';
	import Alert from '#lib/components/Alert.svelte';
	import AccountBreakdown from '#lib/components/AccountBreakdown.svelte';
	import PageHeader from '#lib/components/PageHeader.svelte';
	import FormPanel from '#lib/components/FormPanel.svelte';
	import FinancialSummary from '#lib/components/FinancialSummary.svelte';
	import ProjectBudget from '#lib/components/ProjectBudget.svelte';
	import type { PageProps } from './$types';

	const { data, form }: PageProps = $props();
	const budgetGroups = $derived(
		(['income', 'expense'] as const).map((kind) => ({
			kind,
			categories: data.config.categories.filter(
				(c) => c.kind === kind && (!c.archived || data.project.budgets[c.id])
			)
		}))
	);
</script>

<div class="space-y-6">
	<PageHeader
		title={data.project.name}
		subtitle={data.project.description ?? m.projects_subtitle()}
		back={{ href: '/projects', label: m.projects_title() }}
	>
		{#snippet actions()}
			<a
				class="btn"
				href="/projects/{encodeURIComponent(data.project.id)}/export.pdf{new URL(
					data.filterUrl,
					'http://localhost'
				).search}"
				download
			>
				<Icon name="documents" />{m.pdf_export()}
			</a>
		{/snippet}
	</PageHeader>
	{#if form?.error}<Alert tone="error">{form.error}</Alert>{/if}
	<ProjectBudget summary={data.budget} current={data.filterUrl} fixed={data.fixedFilters} />

	<TransactionFilters
		filters={data.filters}
		options={data.filterOptions}
		config={data.config}
		current={data.filterUrl}
		fixed={data.fixedFilters}
		canWrite={data.user.canWrite}
	/>
	<FinancialSummary
		total={data.total_cents}
		incoming={data.incoming_cents}
		outgoing={data.outgoing_cents}
		transfers={data.transfer_cents}
		totalLabel={m.project_total()}
	/>
	<AccountBreakdown accounts={data.by_account} current={data.filterUrl} fixed={data.fixedFilters} />

	<section class="table-wrap">
		<h2 class="card-header card-title">{m.project_allocations()}</h2>
		<TransactionTable
			transactions={data.transactions}
			accountNames={Object.fromEntries(
				data.filterOptions?.accounts.map((a) => [a.account_id, a.name]) ?? []
			)}
			filterUrl={data.filterUrl}
			fixedFilters={data.fixedFilters}
			projectId={data.project.id}
		/>
	</section>
	<Pagination
		filters={data.filters}
		current={data.filterUrl}
		total={data.transaction_count}
		hidden={data.hidden_transfer_count}
	/>
	{#if data.user.canWrite}<FormPanel label={m.project_edit()} open={!!form?.error}>
			<form method="POST" action="?/update" class="space-y-4">
				<h2 class="font-semibold">{m.project_edit()}</h2>
				<label class="field">
					<span class="field-label">{m.project_name()}</span><input
						name="name"
						value={data.project.name}
						required
						class="control w-full"
					/>
				</label>
				<label class="field">
					<span class="field-label">{m.common_description()}</span><textarea
						name="description"
						class="control w-full"
						rows="3">{data.project.description ?? ''}</textarea
					>
				</label>
				<fieldset class="space-y-3">
					<legend class="text-sm font-semibold">{m.project_budget_title()}</legend>
					<p class="text-xs text-stone-500">{m.project_budget_edit_hint()}</p>
					<div class="grid gap-6 md:grid-cols-2">
						{#each budgetGroups as group (group.kind)}
							<div class="space-y-2">
								<h3 class="eyebrow">
									{group.kind === 'income' ? m.category_income() : m.category_expense()}
								</h3>
								{#each group.categories as category (category.id)}
									<label class="flex items-center justify-between gap-3 text-sm">
										<span class="min-w-0 truncate">
											{category.name}{#if category.archived}<span class="muted">
													({m.config_archived()})
												</span>{/if}
										</span><input
											name="budget:{category.id}"
											value={data.project.budgets[category.id]
												? (data.project.budgets[category.id] / 100).toFixed(2)
												: ''}
											inputmode="decimal"
											class="control w-36 text-right tabular-nums"
										/>
									</label>
								{/each}
							</div>
						{/each}
					</div>
				</fieldset>
				<button class="btn">{m.common_save()}</button>
			</form>
			<form
				class="mt-4"
				method="POST"
				action="?/delete"
				onsubmit={(event) => {
					if (!confirm(m.project_delete_confirm())) event.preventDefault();
				}}
			>
				<button class="btn-danger">{m.common_delete()}</button>
			</form>
		</FormPanel>{/if}
</div>
