import { render } from 'svelte/server';
import { expect, it } from 'vitest';
import ProjectPage from '../../routes/projects/[id]/+page.svelte';
import { m } from '#lib/paraglide/messages.js';
import { formatMoney } from '#lib/format.ts';

function project(empty = false, error?: string, extra: Record<string, unknown> = {}) {
	return render(ProjectPage, {
		props: {
			data: {
				project: { id: 'p', name: 'Mixed project', budgets: {} },
				budget: {
					sections: [],
					filtered: false,
					budget_cents: null,
					amount_cents: 0,
					total_cents: 0
				},
				total_cents: empty ? 0 : 7000,
				incoming_cents: empty ? 0 : 10000,
				outgoing_cents: empty ? 0 : -3000,
				by_account: empty
					? []
					: [
							{
								account_id: 'cash',
								account_name: 'Cash',
								amount_cents: 7000,
								incoming_cents: 10000,
								outgoing_cents: -3000,
								count: 987654
							}
						],
				allocations: [],
				transactions: [],
				filters: {},
				filterOptions: { accounts: [], thirdParties: [], projects: [] },
				config: { categories: [], paymentModes: [] },
				filterUrl: '/projects/p',
				fixedFilters: { project_id: 'p' },
				user: { canWrite: false },
				transaction_count: 2,
				hidden_transfer_count: 2,
				...extra
			},
			form: error ? { error } : null
		} as never
	}).body;
}

it('shows project and account income, expenses and net even with all transfer rows hidden', () => {
	const html = project();
	for (const text of [
		m.project_total(),
		m.account_incoming(),
		m.account_outgoing(),
		formatMoney(10000),
		formatMoney(-3000),
		formatMoney(7000),
		'Cash',
		'href="/projects/p?account_id=cash"',
		'href="/accounts/cash?project_id=p"'
	])
		expect(html).toContain(text);
	for (const amount of [10000, -3000, 7000])
		expect(html.split(formatMoney(amount))).toHaveLength(3);
	expect(html).not.toContain('987654');
});

it('renders zero totals and the account empty state for an empty project', () => {
	const html = project(true);
	expect(html).toContain(formatMoney(0));
	expect(html).toContain(m.project_no_allocations());
	expect(html).not.toContain('href="/accounts/cash"');
});

it('preserves error feedback alongside the totals', () => {
	expect(project(false, 'Update failed')).toContain('Update failed');
});

it('shows the budget summary with filtered and whole-project amounts and edits positive budgets', () => {
	const line = {
		type: 'category',
		category_id: 'food',
		name: 'Food',
		budget_cents: -20000,
		amount_cents: -5000,
		total_cents: -25000
	};
	const html = project(false, undefined, {
		project: { id: 'p', name: 'Mixed project', budgets: { food: 20000 } },
		budget: {
			filtered: true,
			budget_cents: -20000,
			amount_cents: -5000,
			total_cents: -25000,
			sections: [
				{
					kind: 'expense',
					budget_cents: -20000,
					amount_cents: -5000,
					total_cents: -25000,
					lines: [line]
				},
				{
					kind: null,
					budget_cents: null,
					amount_cents: 0,
					total_cents: 0,
					lines: [
						{ ...line, type: 'uncategorized', category_id: null, budget_cents: null },
						{ ...line, type: 'transfers', category_id: null, budget_cents: null }
					]
				}
			]
		},
		config: {
			categories: [
				{ id: 'food', name: 'Food', kind: 'expense' },
				{ id: 'old', name: 'Old', kind: 'expense', archived: true }
			],
			paymentModes: []
		},
		user: { canWrite: true }
	});
	for (const text of [
		m.project_budget_title(),
		m.project_budget_whole_project(),
		m.project_budget_filtered_legend(),
		formatMoney(-25000),
		'25%',
		'125%',
		'name="budget:food"',
		'value="200.00"',
		'href="/projects/p?category_id=food"',
		'href="/projects/p?category_id=__none__"'
	])
		expect(html).toContain(text);
	expect(html.match(/data-filter="category_id"/g)).toHaveLength(2);
	expect(html).not.toContain('name="budget:old"');
});

it('shows an empty budget summary', () => {
	expect(project(true)).toContain(m.project_budget_empty());
});
