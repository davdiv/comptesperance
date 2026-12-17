<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import Amount from '#lib/components/Amount.svelte';
	import { formatPercent } from '#lib/format.ts';
	import { budgetLineLabel } from '#lib/labels.ts';
	import {
		budgetUsage,
		type BudgetAmounts,
		type BudgetLine,
		type BudgetSummary
	} from '#lib/project-budget.ts';
	import { NO_CATEGORY, type FixedFilters } from '#lib/transaction-filters.ts';
	import FilterLink from '#lib/components/FilterLink.svelte';

	const {
		summary,
		current,
		fixed = {}
	}: { summary: BudgetSummary; current: string; fixed?: FixedFilters } = $props();
	const categoryFilter = (line: BudgetLine) =>
		line.type === 'transfers' ? null : (line.category_id ?? NO_CATEGORY);
	const kindLabel = { income: m.category_income(), expense: m.category_expense() };
</script>

{#snippet amounts(item: BudgetAmounts, expense: boolean)}
	<td class="num">
		{#if item.budget_cents === null}<span class="muted">—</span>{:else}<Amount
				cents={item.budget_cents}
				signed={false}
			/>{/if}
	</td>
	<td class="num"><Amount cents={item.amount_cents} signed={false} /></td>
	{#if summary.filtered}<td class="num muted">
			<Amount cents={item.total_cents} signed={false} />
		</td>{/if}
	<td class="num">
		{#if item.budget_cents === null}<span class="muted">—</span>{:else}<Amount
				cents={item.amount_cents - item.budget_cents}
				class={expense && item.amount_cents < item.budget_cents ? 'text-red-700' : ''}
			/>{/if}
	</td>
{/snippet}

{#snippet usage(item: BudgetAmounts, expense: boolean)}
	{@const filtered = budgetUsage(item.budget_cents, item.amount_cents)}
	{@const total = budgetUsage(item.budget_cents, item.total_cents)}
	<td class="w-56">
		{#if filtered !== null && total !== null}
			{@const over = expense && Math.max(filtered, total) > 1}
			<div class="flex items-center gap-3">
				<div
					class="flex h-2 min-w-24 flex-1 overflow-hidden rounded-full bg-stone-100"
					role="presentation"
				>
					<div
						class={over ? 'bg-red-600' : 'bg-brand-600'}
						style:width="{Math.min(filtered, 1) * 100}%"
					></div>
					<div
						class={over ? 'bg-red-300' : 'bg-brand-200'}
						style:width="{Math.max(Math.min(total, 1) - Math.min(filtered, 1), 0) * 100}%"
					></div>
				</div>
				<span class="w-20 text-right text-xs whitespace-nowrap tabular-nums">
					<span class={over ? 'font-medium text-red-700' : 'text-stone-700'}>
						{formatPercent(filtered)}
					</span>{#if summary.filtered && total !== filtered}<span class="muted">
							{` / ${formatPercent(total)}`}
						</span>{/if}
				</span>
			</div>
		{/if}
	</td>
{/snippet}

<section class="table-wrap" aria-labelledby="project-budget-title">
	<div class="card-header">
		<h2 id="project-budget-title" class="card-title">{m.project_budget_title()}</h2>
		{#if summary.filtered}
			<div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-stone-500">
				<span class="flex items-center gap-1.5">
					<span class="size-2.5 rounded-sm bg-brand-600"></span>{m.project_budget_filtered_legend()}
				</span>
				<span class="flex items-center gap-1.5">
					<span class="size-2.5 rounded-sm bg-brand-200"></span>{m.project_budget_rest_legend()}
				</span>
			</div>
		{/if}
	</div>
	{#if summary.sections.length}
		<table class="table">
			<thead>
				<tr>
					<th>{m.common_category()}</th>
					<th class="num">{m.project_budget()}</th>
					<th class="num">{m.project_budget_actual()}</th>
					{#if summary.filtered}<th class="num">{m.project_budget_whole_project()}</th>{/if}
					<th class="num">{m.project_budget_difference()}</th>
					<th>{m.project_budget_used()}</th>
				</tr>
			</thead>
			{#each summary.sections as section, index (section.kind ?? 'other')}
				<tbody class={index ? 'border-t border-stone-200' : ''}>
					{#if section.kind}
						<tr class="bg-stone-50/60 font-medium text-stone-900">
							<td>{kindLabel[section.kind]}</td>
							{@render amounts(section, section.kind === 'expense')}
							{@render usage(section, section.kind === 'expense')}
						</tr>
					{/if}
					{#each section.lines as line (line.type + (line.category_id ?? ''))}
						{@const expense = section.kind === 'expense'}
						{@const filter = categoryFilter(line)}
						<tr>
							<td class={section.kind ? 'pl-8' : ''}>
								{#if filter}<FilterLink
										field="category_id"
										value={filter}
										label={budgetLineLabel(line)}
										{current}
										{fixed}
										class={line.type === 'unknown' ? 'text-amber-700 hover:underline' : 'link'}
									/>{:else}{budgetLineLabel(line)}{/if}
							</td>
							{@render amounts(line, expense)}
							{@render usage(line, expense)}
						</tr>
					{/each}
				</tbody>
			{/each}
			<tfoot>
				<tr>
					<td>{m.project_budget_total()}</td>
					{@render amounts(summary, false)}
					<td></td>
				</tr>
			</tfoot>
		</table>
	{:else}
		<p class="px-5 py-4 text-sm text-stone-500">{m.project_budget_empty()}</p>
	{/if}
</section>
